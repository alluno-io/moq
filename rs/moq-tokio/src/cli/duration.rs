//! Human-readable configuration durations.

use std::fmt;
use std::str::FromStr;

const NANOS_PER_SEC: u128 = 1_000_000_000;
const MINUTE: u64 = 60;
const HOUR: u64 = 60 * MINUTE;
const DAY: u64 = 24 * HOUR;
/// 30.44 days, a twelfth of [`YEAR`] to the nearest hundredth of a day.
const MONTH: u64 = 2_630_016;
/// 365.25 days.
const YEAR: u64 = 31_557_600;

/// A duration written as `500ms` or `2m` on the command line and in config files.
#[derive(
	Clone,
	Copy,
	Debug,
	Default,
	Eq,
	Hash,
	Ord,
	PartialEq,
	PartialOrd,
	serde_with::SerializeDisplay,
	serde_with::DeserializeFromStr,
)]
pub struct Duration(std::time::Duration);

/// Why a written duration could not be read.
#[derive(Clone, Debug, Eq, PartialEq, thiserror::Error)]
#[non_exhaustive]
pub enum DurationError {
	/// Nothing was written.
	#[error("value was empty")]
	Empty,
	/// A number was missing or malformed.
	#[error("expected a number, found {0:?}")]
	Number(String),
	/// A number had no unit after it.
	#[error("time unit needed, for example {0}sec or {0}ms")]
	MissingUnit(String),
	/// The unit is not one this reads.
	#[error("unknown time unit {0:?}, supported units: ns, us, ms, sec, min, hours, days, weeks, months, years")]
	UnknownUnit(String),
	/// The value does not fit, or is finer than a nanosecond.
	#[error("number is too large or finer than 1ns")]
	Range,
}

impl From<std::time::Duration> for Duration {
	fn from(value: std::time::Duration) -> Self {
		Self(value)
	}
}

impl From<Duration> for std::time::Duration {
	fn from(value: Duration) -> Self {
		value.0
	}
}

/// The nanoseconds in one `unit`.
fn unit_nanos(unit: &str) -> Result<u128, DurationError> {
	let secs = match unit {
		"nanos" | "nsec" | "ns" => return Ok(1),
		"usec" | "us" | "µs" => return Ok(1_000),
		"millis" | "msec" | "ms" => return Ok(1_000_000),
		"seconds" | "second" | "secs" | "sec" | "s" => 1,
		"minutes" | "minute" | "mins" | "min" | "m" => MINUTE,
		"hours" | "hour" | "hrs" | "hr" | "h" => HOUR,
		"days" | "day" | "d" => DAY,
		"weeks" | "week" | "wks" | "wk" | "w" => 7 * DAY,
		"months" | "month" | "M" => MONTH,
		"years" | "year" | "yrs" | "yr" | "y" => YEAR,
		_ => return Err(DurationError::UnknownUnit(unit.to_string())),
	};
	Ok(u128::from(secs) * NANOS_PER_SEC)
}

/// The nanoseconds in `number` of a unit `scale` nanoseconds long, exact or refused.
fn scaled(number: &str, scale: u128) -> Result<u128, DurationError> {
	let digits: String = number.chars().filter(|c| !c.is_whitespace()).collect();
	let (whole, fraction) = digits.split_once('.').unwrap_or((&digits, "0"));
	let read = |part: &str| {
		if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
			return Err(DurationError::Number(number.trim().to_string()));
		}
		part.parse::<u64>().map(u128::from).map_err(|_| DurationError::Range)
	};
	let whole = read(whole)? * scale;
	let part = read(fraction)? * scale;
	let places = u32::try_from(fraction.len()).map_err(|_| DurationError::Range)?;
	let denominator = 10u128.checked_pow(places).ok_or(DurationError::Range)?;
	if !part.is_multiple_of(denominator) {
		return Err(DurationError::Range);
	}
	Ok(whole + part / denominator)
}

impl FromStr for Duration {
	type Err = DurationError;

	fn from_str(value: &str) -> Result<Self, Self::Err> {
		let mut rest = value.trim();
		if rest.is_empty() {
			return Err(DurationError::Empty);
		}
		if rest == "0" {
			return Ok(Self::default());
		}
		let mut total = 0u128;
		while !rest.is_empty() {
			let (number, tail) = rest.split_at(rest.find(char::is_alphabetic).unwrap_or(rest.len()));
			let (unit, next) = tail.split_at(tail.find(|c: char| !c.is_alphabetic()).unwrap_or(tail.len()));
			if unit.is_empty() {
				scaled(number, 1)?;
				return Err(DurationError::MissingUnit(number.trim().to_string()));
			}
			total = total
				.checked_add(scaled(number, unit_nanos(unit)?)?)
				.ok_or(DurationError::Range)?;
			rest = next.trim_start();
		}
		let secs = u64::try_from(total / NANOS_PER_SEC).map_err(|_| DurationError::Range)?;
		let nanos = (total % NANOS_PER_SEC) as u32;
		Ok(Self(std::time::Duration::new(secs, nanos)))
	}
}

impl fmt::Display for Duration {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		let secs = self.0.as_secs();
		let nanos = u64::from(self.0.subsec_nanos());
		let in_year = secs % YEAR;
		let in_month = in_year % MONTH;
		let in_day = in_month % DAY;
		let parts = [
			(secs / YEAR, "year", "s"),
			(in_year / MONTH, "month", "s"),
			(in_month / DAY, "day", "s"),
			(in_day / HOUR, "h", ""),
			(in_day % HOUR / MINUTE, "m", ""),
			(in_day % MINUTE, "s", ""),
			(nanos / 1_000_000, "ms", ""),
			(nanos / 1_000 % 1_000, "us", ""),
			(nanos % 1_000, "ns", ""),
		];
		let mut separator = "";
		for (value, unit, plural) in parts {
			if value > 0 {
				let plural = if value > 1 { plural } else { "" };
				write!(f, "{separator}{value}{unit}{plural}")?;
				separator = " ";
			}
		}
		if separator.is_empty() {
			f.write_str("0s")
		} else {
			Ok(())
		}
	}
}

// Exercise the same precedence contract for each duration config, including its
// own interpretation of zero (disabled, unlimited, or a minimum pacing floor).
#[cfg(test)]
macro_rules! test_config_duration {
	($name:ident, $config:ty, $field:ident, $flag:literal, $resolve:expr, $expected:expr) => {
		#[test]
		fn $name() {
			#[derive(usage_rs::Cli)]
			#[usage(unknown_flags = "error", args_override_self = false)]
			#[usage(settings)]
			struct Wrapper {
				#[usage(flatten)]
				config: $config,
			}
			let parse = |args: &[&str]| {
				let args = args.iter().map(std::ffi::OsStr::new).collect::<Vec<_>>();
				Wrapper::parse_from(&args).unwrap().config
			};
			let merged = |config: &$config| -> $config { toml::Value::try_from(config).unwrap().try_into().unwrap() };
			let resolve = $resolve;
			let expected = $expected;
			let default = resolve(&<$config>::default());
			assert_eq!(resolve(&parse(&[])), default, "parsed default");
			assert_eq!(resolve(&merged(&parse(&[]))), default, "merged default");
			let mut unset = <$config>::default();
			unset.$field = None;
			assert_eq!(resolve(&unset), default, "unset uses the default");
			assert_eq!(resolve(&merged(&unset)), default, "unset round-trip");
			for value in [std::time::Duration::ZERO, std::time::Duration::from_secs(3)] {
				for mut config in [parse(&[]), merged(&parse(&[])), <$config>::default()] {
					config.$field = Some(value.into());
					assert_eq!(resolve(&config), expected(value), "typed {value:?}");
					assert_eq!(resolve(&merged(&config)), expected(value), "round-trip {value:?}");
				}
				let flag_value = if value.is_zero() { "3s" } else { "0s" };
				for mut config in [parse(&[$flag, flag_value]), merged(&parse(&[$flag, flag_value]))] {
					config.$field = Some(value.into());
					assert_eq!(
						resolve(&config),
						expected(value),
						"typed assignment replaces the parsed flag"
					);
				}
			}
		}
	};
}
#[cfg(test)]
pub(crate) use test_config_duration;

#[cfg(test)]
mod tests {
	use super::*;

	fn read(value: &str) -> Result<std::time::Duration, DurationError> {
		value.parse::<Duration>().map(Into::into)
	}

	#[test]
	fn reads_every_unit_and_its_spellings() {
		for (spellings, nanos) in [
			(&["nanos", "nsec", "ns"][..], 1u128),
			(&["usec", "us", "µs"], 1_000),
			(&["millis", "msec", "ms"], 1_000_000),
			(&["seconds", "second", "secs", "sec", "s"], NANOS_PER_SEC),
			(&["minutes", "minute", "mins", "min", "m"], 60 * NANOS_PER_SEC),
			(&["hours", "hour", "hrs", "hr", "h"], 3_600 * NANOS_PER_SEC),
			(&["days", "day", "d"], 86_400 * NANOS_PER_SEC),
			(&["weeks", "week", "wks", "wk", "w"], 604_800 * NANOS_PER_SEC),
			(&["months", "month", "M"], 2_630_016 * NANOS_PER_SEC),
			(&["years", "year", "yrs", "yr", "y"], 31_557_600 * NANOS_PER_SEC),
		] {
			for unit in spellings {
				assert_eq!(read(&format!("3{unit}")).unwrap().as_nanos(), 3 * nanos, "{unit}");
			}
		}
	}

	#[test]
	fn reads_sums_spaces_and_fractions() {
		let millis = |value| read(value).unwrap().as_millis();
		assert_eq!(millis("0"), 0);
		assert_eq!(millis("1h 30m"), 5_400_000);
		assert_eq!(millis("1h30m 5 s"), 5_405_000);
		assert_eq!(millis(" 1.5s "), 1_500);
		assert_eq!(millis("0.25h"), 900_000);
	}

	#[test]
	fn refuses_what_it_cannot_hold_exactly() {
		assert_eq!(read(""), Err(DurationError::Empty));
		assert_eq!(read("5"), Err(DurationError::MissingUnit("5".into())));
		assert_eq!(read("5 parsecs"), Err(DurationError::UnknownUnit("parsecs".into())));
		for value in ["s", "-5s", "1.s", ".5s", "1.2.3s", "1,5s"] {
			assert!(matches!(read(value), Err(DurationError::Number(_))), "{value}");
		}
		for value in ["1.5ns", "18446744073709551616s", "18446744073709551615y"] {
			assert_eq!(read(value), Err(DurationError::Range), "{value}");
		}
	}

	#[test]
	fn writes_what_it_reads() {
		for (value, written) in [
			(std::time::Duration::ZERO, "0s"),
			(std::time::Duration::from_millis(1_500), "1s 500ms"),
			(std::time::Duration::from_secs(5_400), "1h 30m"),
			(
				std::time::Duration::from_secs(2 * YEAR + MONTH + 2 * DAY),
				"2years 1month 2days",
			),
			(
				std::time::Duration::MAX,
				"584542046090years 7months 15days 17h 5m 3s 999ms 999us 999ns",
			),
		] {
			assert_eq!(Duration::from(value).to_string(), written);
			assert_eq!(read(written).unwrap(), value);
		}
	}
}
