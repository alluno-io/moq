const QUIET = 1e-12;

export interface Match {
	at: number;
	similarity: number;
}

export function similarity(signal: Float32Array, a: number, b: number, length: number, stride = 1): number {
	let product = 0;
	let left = 0;
	let right = 0;
	for (let i = 0; i < length; i += stride) {
		const x = signal[a + i];
		const y = signal[b + i];
		product += x * y;
		left += x * x;
		right += y * y;
	}
	const energy = Math.sqrt(left * right);
	return energy > QUIET ? product / energy : 1;
}

export function match(signal: Float32Array, at: number, from: number, to: number, length: number, stride = 1): Match {
	let best = from;
	let top = Number.NEGATIVE_INFINITY;
	for (let candidate = from; candidate <= to; candidate += stride) {
		const score = similarity(signal, at, candidate, length, stride);
		if (score > top) {
			top = score;
			best = candidate;
		}
	}
	if (stride > 1) {
		const low = Math.max(from, best - stride + 1);
		const high = Math.min(to, best + stride - 1);
		top = Number.NEGATIVE_INFINITY;
		for (let candidate = low; candidate <= high; candidate++) {
			const score = similarity(signal, at, candidate, length);
			if (score > top) {
				top = score;
				best = candidate;
			}
		}
	}
	return { at: best, similarity: top };
}
