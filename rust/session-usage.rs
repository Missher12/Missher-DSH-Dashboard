use std::cell::RefCell;
use std::collections::HashMap;
use std::collections::hash_map::Entry;

// Sizes and field order are part of the ABI consumed by src/usage-wasm.ts.
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct Usage {
    tokens: [f64; 4],
    reported: f64,
    missing: f64,
    tool_calls: f64,
    turns: f64,
    duration_ms: f64,
}

impl Usage {
    fn add_tokens(&mut self, tokens: [f64; 4]) {
        for (bucket, amount) in self.tokens.iter_mut().zip(tokens) {
            *bucket += amount;
        }
    }

    fn add(&mut self, other: Self) {
        self.add_tokens(other.tokens);
        self.reported += other.reported;
        self.missing += other.missing;
        self.tool_calls += other.tool_calls;
        self.turns += other.turns;
        self.duration_ms += other.duration_ms;
    }
}

struct Sample {
    at: f64,
    tokens: Option<[f64; 4]>,
}

type Step = (u64, u64);

#[derive(Default)]
struct SessionUsage {
    turns: HashMap<u64, f64>,
    retries: HashMap<Step, usize>,
    sample_indices: HashMap<(Step, usize), usize>,
    samples: Vec<Sample>,
    hours: Vec<Usage>,
}

#[link(wasm_import_module = "dashboard")]
unsafe extern "C" {
    fn hour_index(at: f64) -> u32;
}

fn hour(hours: &mut Vec<Usage>, at: f64) -> &mut Usage {
    // The host owns the time zone and returns consecutive indices for local hours.
    let index = unsafe { hour_index(at) } as usize;
    if index == hours.len() {
        hours.push(Usage::default());
    }
    &mut hours[index]
}

fn key(value: f64) -> u64 {
    if value == 0.0 { 0 } else { value.to_bits() }
}

impl SessionUsage {
    fn reset(&mut self) {
        self.turns.clear();
        self.retries.clear();
        self.sample_indices.clear();
        self.samples.clear();
        self.hours.clear();
    }

    fn record_sample(&mut self, step: Step, at: f64, tokens: [f64; 4]) {
        let valid = tokens
            .iter()
            .all(|&value| (0.0..=MAX_SAFE_INTEGER).contains(&value) && value.fract() == 0.0)
            && tokens.iter().sum::<f64>() <= MAX_SAFE_INTEGER;
        let sample = Sample {
            at,
            tokens: valid.then_some(tokens),
        };
        let retry = self.retries.get(&step).copied().unwrap_or(0);
        match self.sample_indices.entry((step, retry)) {
            Entry::Vacant(entry) => {
                entry.insert(self.samples.len());
                self.samples.push(sample);
            }
            // Replacement preserves the original insertion order used for overflow checks.
            Entry::Occupied(entry) if valid => self.samples[*entry.get()] = sample,
            Entry::Occupied(_) => {}
        }
    }

    fn finish(&mut self) -> *const Usage {
        let mut accepted = 0.0;
        for sample in &self.samples {
            let usage = hour(&mut self.hours, sample.at);
            if let Some(tokens) = sample.tokens {
                let total = tokens.iter().sum::<f64>();
                if accepted + total <= MAX_SAFE_INTEGER {
                    accepted += total;
                    usage.reported += 1.0;
                    usage.add_tokens(tokens);
                    continue;
                }
            }
            usage.missing += 1.0;
        }
        let mut lifetime = Usage::default();
        for &usage in &self.hours {
            lifetime.add(usage);
        }
        self.hours.push(lifetime);
        self.hours.as_ptr()
    }
}

thread_local! {
    static SESSION: RefCell<SessionUsage> = RefCell::new(SessionUsage::default());
}

#[unsafe(no_mangle)]
pub extern "C" fn usage_abi_version() -> u32 {
    1
}

#[unsafe(no_mangle)]
pub extern "C" fn start_usage() {
    SESSION.with(|cell| cell.borrow_mut().reset());
}

#[unsafe(no_mangle)]
pub extern "C" fn start_turn(turn: f64, at: f64) {
    SESSION.with(|cell| cell.borrow_mut().turns.insert(key(turn), at));
}

#[unsafe(no_mangle)]
pub extern "C" fn end_turn(turn: f64, at: f64) {
    SESSION.with(|cell| {
        let mut session = cell.borrow_mut();
        if let Some(start) = session
            .turns
            .remove(&key(turn))
            .filter(|&start| at >= start)
        {
            let usage = hour(&mut session.hours, at);
            usage.turns += 1.0;
            usage.duration_ms += at - start;
        }
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn record_tool(at: f64) {
    SESSION.with(|cell| hour(&mut cell.borrow_mut().hours, at).tool_calls += 1.0);
}

#[unsafe(no_mangle)]
pub extern "C" fn start_retry(turn: f64, step: f64) {
    SESSION.with(|cell| {
        *cell
            .borrow_mut()
            .retries
            .entry((key(turn), key(step)))
            .or_default() += 1
    });
}

#[unsafe(no_mangle)]
pub extern "C" fn record_sample(
    turn: f64,
    step: f64,
    at: f64,
    uncached_input: f64,
    cache_read: f64,
    cache_write: f64,
    output: f64,
) {
    SESSION.with(|cell| {
        cell.borrow_mut().record_sample(
            (key(turn), key(step)),
            at,
            [uncached_input, cache_read, cache_write, output],
        )
    });
}

// The returned rows are indexed by hour_index, followed by the lifetime total.
// Rust owns the buffer. The caller reads it before starting the next session.
#[unsafe(no_mangle)]
pub extern "C" fn finish_usage() -> *const Usage {
    SESSION.with(|cell| cell.borrow_mut().finish())
}
