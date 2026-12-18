import { Micro, type Milli, Second } from "@moq/clock";
import { ringCapacity } from "./latency";
import { match } from "./stretch";

const SHORTEST = 0.0025;
const LONGEST = 0.015;
const OVERLAP = 0.005;
const SMOOTH = 0.002;
const HOLD = 0.02;
const FADE_SHORTEST = 0.01;
const FADE_LONGEST = 0.06;
const WINDOW = 0.5;
const TOLERANCE = 0.01;
const SETTLE = 1;
const SLOWEST = 0.02;
const FASTEST = 0.1;
const SKIP = 0.2;
const SEARCH_RATE = 8000;

export class AudioRingBuffer {
	#buffer: Float32Array[];
	#writeIndex = 0;
	#readIndex = 0;

	readonly rate: number;
	readonly channels: number;
	#stalled = true;
	// Held stalled for the part of the target above the floor, until the next floor update.
	#parked = false;
	#underruns = 0;

	// Samples in the most recent write, i.e. one decoded chunk. The overflow band tolerates this
	// much above the target before dropping, so a ring sitting exactly on the target doesn't drop
	// audio the moment the next chunk lands. The most recent write rather than a running maximum:
	// one oversized decode would otherwise widen the band for the life of the ring.
	#chunk = 0;

	// Buffered mode: play through everything buffered without skipping ahead.
	readonly #buffered: boolean;
	// Un-stall threshold in samples (how much to buffer before playback starts).
	#latencySamples: number;
	// Whether the read/write indices have been anchored to the first inserted sample.
	#anchored = false;
	#first = 0;
	#reach = 0;

	readonly #shortest: number;
	readonly #longest: number;
	readonly #overlap: number;
	readonly #smooth: number;
	readonly #hold: number;
	readonly #fadeShortest: number;
	readonly #fadeLongest: number;
	readonly #window: number;
	readonly #tolerance: number;
	readonly #settle: number;
	readonly #skip: number;
	readonly #stride: number;

	#played = false;
	#dry = 0;
	#source = 0;
	#lag = 0;
	#similar = 0;
	readonly #steps: Float32Array;
	readonly #staged: Float32Array[];
	#stagedAt = 0;
	#stagedEnd = 0;
	readonly #mono: Float32Array;
	#peak = 0;
	#span = 0;
	#correction = 0;
	#wait = 0;
	#jumpTo?: number;

	#concealed = 0;
	#skipped = 0;
	#compressed = 0;
	#stretched = 0;

	constructor(props: {
		rate: number;
		channels: number;
		latency: Milli;
		buffered?: boolean;
	}) {
		if (props.channels <= 0) throw new Error("invalid channels");
		if (props.rate <= 0) throw new Error("invalid sample rate");
		if (props.latency <= 0) throw new Error("invalid latency");

		this.#latencySamples = Math.ceil(props.rate * Second.fromMilli(props.latency));
		if (this.#latencySamples === 0) throw new Error("empty buffer");

		this.rate = props.rate;
		this.channels = props.channels;
		this.#buffered = props.buffered ?? false;

		// The ring holds the latency floor as PCM, with headroom above it, at a capacity the receiver
		// fixes rather than the target: whatever of the target is above the floor stays encoded
		// upstream (the main thread holds it back). The headroom tolerates a burst above the floor in
		// live mode, and in buffered mode keeps the paced decode loop from overflow-dropping.
		const capacity = ringCapacity(this.rate);
		if (this.#latencySamples > capacity) throw new Error("latency exceeds capacity");

		this.#buffer = [];
		for (let i = 0; i < this.channels; i++) {
			this.#buffer[i] = new Float32Array(capacity);
		}

		const samples = (seconds: number) => Math.max(1, Math.round(this.rate * seconds));
		this.#shortest = samples(SHORTEST);
		this.#longest = samples(LONGEST);
		this.#overlap = samples(OVERLAP);
		this.#smooth = samples(SMOOTH);
		this.#hold = samples(HOLD);
		this.#fadeShortest = samples(FADE_SHORTEST);
		this.#fadeLongest = samples(FADE_LONGEST);
		this.#window = samples(WINDOW);
		this.#tolerance = samples(TOLERANCE);
		this.#settle = samples(SETTLE);
		this.#skip = samples(SKIP);
		this.#stride = Math.max(1, Math.floor(this.rate / SEARCH_RATE));

		this.#steps = new Float32Array(this.channels);
		this.#staged = [];
		for (let i = 0; i < this.channels; i++) {
			this.#staged[i] = new Float32Array(this.#overlap + this.#longest);
		}
		this.#mono = new Float32Array(2 * this.#overlap + this.#longest);
	}

	get stalled(): boolean {
		return this.#stalled;
	}

	/** How many times the reader has run dry mid-playback. */
	get underruns(): number {
		return this.#underruns;
	}

	get concealed(): number {
		return this.#concealed;
	}

	get skipped(): number {
		return this.#skipped;
	}

	get compressed(): number {
		return this.#compressed;
	}

	get stretched(): number {
		return this.#stretched;
	}

	get timestamp(): Micro {
		return Micro.fromSecond((this.#readIndex / this.rate) as Second);
	}

	/** Whether an insert has anchored the indices since creation or the last reset. */
	get anchored(): boolean {
		return this.#anchored;
	}

	get length(): number {
		return this.#writeIndex - this.#readIndex;
	}

	get capacity(): number {
		return this.#buffer[0]?.length;
	}

	/** Move the floor, which never exceeds the fixed capacity, and end a park. */
	setLatency(latency: Milli): void {
		const latencySamples = Math.ceil(this.rate * Second.fromMilli(latency));
		if (latencySamples <= 0) throw new Error("empty buffer");
		if (latencySamples > this.capacity) throw new Error("latency exceeds capacity");

		if (latencySamples > this.#latencySamples && (this.#buffered || !this.#played)) this.#stalled = true;
		this.#latencySamples = latencySamples;
		this.#parked = false;

		// Resume a refill that the buffer already covers, which `write` would only notice on the
		// next frame, never for a source that has stopped.
		if (this.length >= this.#resume()) this.#stalled = false;
	}

	/**
	 * Hold playback until the next floor update, keeping what is buffered.
	 *
	 * For a rise in the part of the target held encoded upstream: the ring already covers its floor,
	 * so only the main thread knows when the received media covers the rest. A write does not resume
	 * it, since output decoded before the park may still land.
	 */
	park(): void {
		this.#stalled = true;
		this.#parked = true;
	}

	write(timestamp: Micro, data: Float32Array[]): void {
		if (data.length !== this.channels) throw new Error("wrong number of channels");

		let start = Math.round(Second.fromMicro(timestamp) * this.rate);
		let samples = data[0].length;

		// Anchor both indices to the first sample so we play from its timestamp instead of
		// gap-filling silence from index 0 to a large timestamp, which would both waste the
		// ring on zeros and report a playhead a floor behind the first real sample.
		if (!this.#anchored) {
			this.#readIndex = start;
			this.#writeIndex = start;
			this.#first = start;
			this.#reach = start;
			this.#anchored = true;
		}

		// Ignore samples that are too old (before the read index)
		let offset = this.#readIndex - start;
		if (offset > samples) {
			// All samples are too old, ignore them
			return;
		} else if (offset > 0) {
			// Some samples are too old, skip them
			samples -= offset;
			start += offset;
		} else {
			offset = 0;
		}

		const end = start + samples;
		this.#chunk = data[0].length;

		const playing = !this.#stalled && !this.#buffered;
		const band = Math.min(this.#latencySamples + Math.max(this.#chunk, this.#skip), this.capacity);
		if (playing && end - this.#readIndex > band) {
			this.#jumpTo = end - Math.min(this.#latencySamples, this.capacity);
		}
		if (end - this.#readIndex > this.capacity) {
			this.#skipped += end - this.capacity - this.#readIndex;
			this.#readIndex = end - this.capacity;
		}

		// Fill gaps with zeros if there's a discontinuity
		if (start > this.#writeIndex) {
			const gapSize = Math.min(start - this.#writeIndex, this.#buffer[0].length);
			if (gapSize === 1) {
				console.warn("floating point inaccuracy detected");
			}

			for (let channel = 0; channel < this.channels; channel++) {
				const dst = this.#buffer[channel];
				for (let i = 0; i < gapSize; i++) {
					const writePos = (this.#writeIndex + i) % dst.length;
					dst[writePos] = 0;
				}
			}
		}

		// Write the actual samples
		for (let channel = 0; channel < this.channels; channel++) {
			let src = data[channel];
			src = src.subarray(src.length - samples);

			const dst = this.#buffer[channel];
			if (src.length !== samples) throw new Error("mismatching number of samples");

			for (let i = 0; i < samples; i++) {
				const writePos = (start + i) % dst.length;
				dst[writePos] = src[i];
			}
		}

		// Update write index, but only if we're moving forward
		if (end > this.#writeIndex) {
			this.#writeIndex = end;
		}
		if (end > this.#reach) {
			this.#reach = end;
		}

		if (!this.#parked && this.length >= this.#resume()) {
			this.#stalled = false;
		}
	}

	/**
	 * Drop buffered samples at or after `timestamp`, keeping whatever is already due.
	 *
	 * A successor track overwrites the slots its own samples land on, but anything the previous
	 * track wrote beyond them would otherwise still play once the successor runs out.
	 */
	truncate(timestamp: Micro): void {
		const target = Math.round(Second.fromMicro(timestamp) * this.rate);
		if (target >= this.#writeIndex) return;
		// Never retreat past the playhead: those samples are already due.
		this.#writeIndex = Math.max(target, this.#readIndex);
		if (this.#jumpTo !== undefined && this.#jumpTo >= this.#writeIndex) this.#jumpTo = undefined;
	}

	// Flush all buffered samples and re-stall, ready to anchor the next utterance.
	reset(): void {
		this.#readIndex = 0;
		this.#writeIndex = 0;
		this.#stalled = true;
		this.#parked = false;
		this.#anchored = false;
		this.#first = 0;
		this.#reach = 0;
		this.#played = false;
		this.#dry = 0;
		this.#stagedAt = 0;
		this.#stagedEnd = 0;
		this.#peak = 0;
		this.#span = 0;
		this.#correction = 0;
		this.#wait = 0;
		this.#jumpTo = undefined;
	}

	read(output: Float32Array[]): number {
		if (output.length !== this.channels) throw new Error("wrong number of channels");
		const total = output[0].length;
		for (const channel of output) {
			if (channel.length !== total) throw new Error("mismatching number of samples");
		}
		if (this.#buffered) return this.#take(output);
		if (this.#stalled && this.#dry === 0) return 0;

		const level = this.#writeIndex - this.#readIndex;
		const underruns = this.#underruns;
		let filled = 0;
		let heard = total;
		while (filled < total) {
			if (this.#stagedAt < this.#stagedEnd) filled += this.#drain(output, filled);
			else if (this.#stalled) {
				heard = this.#conceal(output, filled);
				filled = total;
			} else if (this.#dry > 0) this.#merge();
			else if (this.#readIndex >= this.#writeIndex) this.#runDry();
			else if (this.#jumpTo !== undefined) this.#jump();
			else if (this.#correction === 0 || this.#wait > 0 || !this.#shift()) filled += this.#copy(output, filled);
		}
		this.#played = true;
		if (this.#underruns === underruns) this.#track(level, total);
		return heard;
	}

	#take(output: Float32Array[]): number {
		if (this.#stalled) return 0;
		const samples = this.#copy(output, 0);
		if (samples <= 0) {
			this.#stalled = true;
			this.#underruns++;
			return 0;
		}
		if (samples < output[0].length) this.#underruns++;
		return samples;
	}

	#resume(): number {
		if (this.#dry === 0) return this.#latencySamples;
		const need = Math.min(this.#latencySamples, this.#overlap + this.#longest);
		return this.#gain(this.#dry) >= 0.5 ? need : Math.max(need, Math.ceil(this.#latencySamples / 2));
	}

	#oldest(): number {
		return Math.max(this.#first, this.#reach - this.capacity);
	}

	#sample(channel: number, index: number): number {
		const buffer = this.#buffer[channel];
		return buffer[index % buffer.length];
	}

	#mix(index: number): number {
		let sum = 0;
		for (let channel = 0; channel < this.channels; channel++) sum += this.#sample(channel, index);
		return sum;
	}

	#copy(output: Float32Array[], filled: number): number {
		const samples = Math.min(this.#writeIndex - this.#readIndex, output[0].length - filled);
		for (let channel = 0; channel < this.channels; channel++) {
			const dst = output[channel];
			const src = this.#buffer[channel];
			for (let i = 0; i < samples; i++) {
				dst[filled + i] = src[(this.#readIndex + i) % src.length];
			}
		}
		this.#readIndex += Math.max(0, samples);
		return samples;
	}

	#drain(output: Float32Array[], filled: number): number {
		const samples = Math.min(this.#stagedEnd - this.#stagedAt, output[0].length - filled);
		for (let channel = 0; channel < this.channels; channel++) {
			output[channel].set(this.#staged[channel].subarray(this.#stagedAt, this.#stagedAt + samples), filled);
		}
		this.#stagedAt += samples;
		return samples;
	}

	#stage(samples: number): void {
		this.#stagedAt = 0;
		this.#stagedEnd = samples;
	}

	#runDry(): void {
		this.#stalled = true;
		this.#underruns++;
		this.#correction = 0;
		this.#peak = 0;
		this.#span = 0;
		this.#jumpTo = undefined;

		const source = this.#readIndex;
		this.#source = source;
		const history = source - this.#oldest();
		const longest = Math.min(this.#longest, history - this.#overlap - 1);
		if (longest < 1) {
			this.#lag = history > 0 ? 1 : 0;
			this.#similar = 0;
			this.#steps.fill(0);
			return;
		}
		const shortest = Math.min(this.#shortest, longest);
		const span = longest + this.#overlap;
		for (let i = 0; i < span; i++) this.#mono[i] = this.#mix(source - span + i);
		const found = match(this.#mono, longest, 0, longest - shortest, this.#overlap, this.#stride);
		this.#lag = longest - found.at;
		this.#similar = Math.min(1, Math.max(0, found.similarity));
		for (let channel = 0; channel < this.channels; channel++) {
			this.#steps[channel] = this.#sample(channel, source - 1) - this.#sample(channel, source - this.#lag - 1);
		}
	}

	#gain(k: number): number {
		const hold = this.#hold * this.#similar;
		if (k < hold) return 1;
		const fade = this.#fadeShortest + (this.#fadeLongest - this.#fadeShortest) * this.#similar;
		return Math.max(0, 1 - (k - hold) / fade);
	}

	#hidden(channel: number, k: number): number {
		const lag = this.#lag;
		if (lag === 0) return 0;
		const gain = this.#gain(k);
		if (gain === 0) return 0;
		const phase = k % lag;
		const smooth = phase < this.#smooth ? 1 - phase / this.#smooth : 0;
		return (this.#sample(channel, this.#source - lag + phase) + this.#steps[channel] * smooth) * gain;
	}

	#conceal(output: Float32Array[], filled: number): number {
		const total = output[0].length;
		let heard = filled;
		for (let i = filled; i < total; i++) {
			if (this.#lag > 0 && this.#gain(this.#dry + i - filled) > 0) heard = i + 1;
		}
		for (let channel = 0; channel < this.channels; channel++) {
			const dst = output[channel];
			for (let i = filled; i < total; i++) dst[i] = this.#hidden(channel, this.#dry + i - filled);
		}
		this.#concealed += total - filled;
		this.#dry += total - filled;
		return heard;
	}

	#merge(): void {
		const start = this.#readIndex;
		const available = this.#writeIndex - start;
		const overlap = Math.min(this.#overlap, available);
		const audible = this.#lag > 0 && this.#gain(this.#dry) > 0;
		const reach = audible ? Math.min(this.#lag - 1, available - overlap) : 0;
		let shift = 0;
		if (reach > 0) {
			for (let i = 0; i < overlap; i++) {
				let sum = 0;
				for (let channel = 0; channel < this.channels; channel++) sum += this.#hidden(channel, this.#dry + i);
				this.#mono[i] = sum;
			}
			for (let i = 0; i < reach + overlap; i++) this.#mono[overlap + i] = this.#mix(start + i);
			shift = match(this.#mono, 0, overlap, overlap + reach, overlap, this.#stride).at - overlap;
		}
		for (let channel = 0; channel < this.channels; channel++) {
			const staged = this.#staged[channel];
			for (let i = 0; i < overlap; i++) {
				const weight = (i + 1) / (overlap + 1);
				const hidden = audible ? this.#hidden(channel, this.#dry + i) : 0;
				staged[i] = hidden * (1 - weight) + this.#sample(channel, start + shift + i) * weight;
			}
		}
		this.#stage(overlap);
		this.#readIndex = start + shift + overlap;
		this.#compressed += shift;
		this.#dry = 0;
		this.#peak = 0;
		this.#span = 0;
	}

	#jump(): void {
		const to = this.#jumpTo ?? this.#readIndex;
		this.#jumpTo = undefined;
		const from = this.#readIndex;
		if (to <= from) return;
		const overlap = Math.min(this.#overlap, this.#writeIndex - to);
		for (let channel = 0; channel < this.channels; channel++) {
			const staged = this.#staged[channel];
			for (let i = 0; i < overlap; i++) {
				const weight = (i + 1) / (overlap + 1);
				staged[i] = this.#sample(channel, from + i) * (1 - weight) + this.#sample(channel, to + i) * weight;
			}
		}
		this.#stage(Math.max(0, overlap));
		this.#readIndex = to + Math.max(0, overlap);
		this.#skipped += to - from;
		this.#correction = 0;
		this.#peak = 0;
		this.#span = 0;
	}

	#shift(): boolean {
		const start = this.#readIndex;
		const available = this.#writeIndex - start;
		const overlap = this.#overlap;
		const magnitude = Math.abs(this.#correction);
		const longest = Math.min(this.#longest, Math.max(this.#shortest, magnitude));
		const shortest = Math.min(this.#shortest, longest);
		let lag: number;
		if (this.#correction > 0) {
			if (available < longest + overlap) return false;
			for (let i = 0; i < longest + overlap; i++) this.#mono[i] = this.#mix(start + i);
			lag = match(this.#mono, 0, shortest, longest, overlap, this.#stride).at;
			for (let channel = 0; channel < this.channels; channel++) {
				const staged = this.#staged[channel];
				for (let i = 0; i < overlap; i++) {
					const weight = (i + 1) / (overlap + 1);
					staged[i] =
						this.#sample(channel, start + i) * (1 - weight) +
						this.#sample(channel, start + lag + i) * weight;
				}
			}
			this.#stage(overlap);
			this.#readIndex = start + lag + overlap;
			this.#compressed += lag;
			this.#correction = Math.max(0, this.#correction - lag);
			this.#peak -= lag;
		} else {
			if (available < overlap || start - this.#oldest() < longest) return false;
			for (let i = 0; i < longest + overlap; i++) this.#mono[i] = this.#mix(start - longest + i);
			lag = longest - match(this.#mono, longest, 0, longest - shortest, overlap, this.#stride).at;
			for (let channel = 0; channel < this.channels; channel++) {
				const staged = this.#staged[channel];
				for (let i = 0; i < overlap; i++) {
					const weight = (i + 1) / (overlap + 1);
					staged[i] =
						this.#sample(channel, start + i) * (1 - weight) +
						this.#sample(channel, start - lag + i) * weight;
				}
				for (let i = 0; i < lag; i++) staged[overlap + i] = this.#sample(channel, start - lag + overlap + i);
			}
			this.#stage(overlap + lag);
			this.#readIndex = start + overlap;
			this.#stretched += lag;
			this.#correction = Math.min(0, this.#correction + lag);
			this.#peak += lag;
		}
		this.#wait = Math.round(lag / Math.min(FASTEST, Math.max(SLOWEST, magnitude / this.#settle)));
		if (Math.abs(this.#correction) < this.#shortest) this.#correction = 0;
		return true;
	}

	#track(level: number, total: number): void {
		if (this.#stalled || this.#dry > 0) return;
		this.#wait -= total;
		this.#peak = Math.max(this.#peak, level);
		this.#span += total;
		if (this.#span < this.#window) return;
		const excess = this.#peak - this.#latencySamples;
		const over = excess > Math.max(this.#chunk, this.#tolerance);
		this.#correction = over || excess < -this.#tolerance ? excess : 0;
		this.#peak = 0;
		this.#span = 0;
	}
}
