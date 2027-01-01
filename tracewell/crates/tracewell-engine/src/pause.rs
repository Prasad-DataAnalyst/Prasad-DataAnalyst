//! Pausing a long job (NFR-05, SAD decision D-33), as the TypeScript engine's JobManager does.
//!
//! A job of a kind that can pause waits at its next pause point once asked: the places where it
//! reports progress, which it reaches without holding the engine's lock and before it commits
//! anything. While a job is paused, or asked to pause, the engine refuses changes and new jobs, as
//! the TypeScript engine does, whose changes run one at a time and would otherwise wait for it.

use crate::error::{EngineError, Text};
use crate::tx;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Condvar, Mutex};

/// The kinds of job that pause where they report progress (model/jobs.ts PAUSABLE_JOBS).
pub const PAUSABLE_JOBS: [&str; 5] = ["import", "check", "export", "save", "open"];

/// The calls refused while a job is paused or asked to pause (engine-api HELD_WHILE_PAUSED).
pub const HELD_WHILE_PAUSED: [&str; 19] = [
    "newProject",
    "setProfile",
    "openProject",
    "saveProject",
    "importFile",
    "runChecks",
    "decide",
    "installRulePack",
    "applyStep",
    "removeStep",
    "compareDatasets",
    "productionReport",
    "emissionStatements",
    "reconcile",
    "attribute",
    "exportData",
    "exportMethane",
    "applyRecipe",
    "recoverProject",
];

/// Why a running job of a kind that does not pause was not paused (model/jobs.ts notPausableError).
pub fn not_pausable(kind: &str) -> EngineError {
    let message: Text = match kind {
        "step" => tx!("A step being applied cannot be paused."),
        "recipe" => tx!("A recipe run cannot be paused."),
        "compare" => tx!("A comparison cannot be paused."),
        "report" => tx!("A report being worked out cannot be paused."),
        "reconcile" => tx!("A reconciliation cannot be paused."),
        "attribute" => tx!("An attribution cannot be paused."),
        _ => tx!("This job cannot be paused."),
    };
    EngineError::invalid(message, tx!("Let it finish, or cancel it."))
}

/// Why a change, or a new job, was refused while a job is paused (model/jobs.ts jobPausedError).
/// The native engine's errors carry no detail, so neither refusal names the job as there.
pub fn job_paused() -> EngineError {
    EngineError::new(
        "JOB_PAUSED",
        tx!(
            "A paused job holds the project: nothing else can change it or start until that job is resumed or cancelled."
        ),
        tx!("Resume or cancel the paused job in the Jobs panel, then try again."),
    )
}

/// A job's pause: asked by the engine's caller, waited on by the job at its pause points.
#[derive(Default)]
pub struct Pause {
    asked: AtomicBool,
    lock: Mutex<()>,
    wake: Condvar,
}

impl Pause {
    /// Asks the job to pause at its next pause point.
    pub fn ask(&self) {
        self.asked.store(true, Ordering::Release);
    }

    pub fn asked(&self) -> bool {
        self.asked.load(Ordering::Acquire)
    }

    /// Lets a paused job go on, or takes back a pause it has not reached yet.
    pub fn release(&self) {
        let _held = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        self.asked.store(false, Ordering::Release);
        self.wake.notify_all();
    }

    /// Wakes a paused job whose cancel flag was just set, so it can end.
    pub fn wake(&self) {
        let _held = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        self.wake.notify_all();
    }

    /// A pause point. Returns at once unless a pause was asked; otherwise calls `paused`, waits
    /// until the pause is released or the job is cancelled, then calls `resumed` unless it was
    /// cancelled. Returns false when the job was cancelled, so the caller can stop reporting.
    pub fn point(
        &self,
        cancel: &AtomicBool,
        paused: impl FnOnce(),
        resumed: impl FnOnce(),
    ) -> bool {
        if cancel.load(Ordering::Relaxed) {
            return false;
        }
        if !self.asked() {
            return true;
        }
        paused();
        let mut held = self.lock.lock().unwrap_or_else(|e| e.into_inner());
        while self.asked() && !cancel.load(Ordering::Relaxed) {
            held = self.wake.wait(held).unwrap_or_else(|e| e.into_inner());
        }
        drop(held);
        if cancel.load(Ordering::Relaxed) {
            return false;
        }
        resumed();
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::sync::mpsc::channel;
    use std::time::Duration;

    #[test]
    fn a_point_passes_unless_a_pause_was_asked() {
        let pause = Pause::default();
        let cancel = AtomicBool::new(false);
        let mut calls = Vec::new();
        assert!(pause.point(&cancel, || calls.push("paused"), || ()));
        assert!(calls.is_empty());
        cancel.store(true, Ordering::Relaxed);
        assert!(!pause.point(&cancel, || (), || ()));
    }

    #[test]
    fn a_paused_job_waits_until_released_then_goes_on() {
        let pause = Arc::new(Pause::default());
        let cancel = Arc::new(AtomicBool::new(false));
        pause.ask();
        let (tx, rx) = channel();
        let job = {
            let (pause, cancel, tx) = (pause.clone(), cancel.clone(), tx.clone());
            std::thread::spawn(move || {
                let went_on = pause.point(
                    &cancel,
                    || tx.send("paused").unwrap(),
                    || tx.send("resumed").unwrap(),
                );
                tx.send(if went_on { "on" } else { "stopped" }).unwrap();
            })
        };
        assert_eq!(rx.recv().unwrap(), "paused");
        // It stays paused until released.
        assert!(rx.recv_timeout(Duration::from_millis(50)).is_err());
        pause.release();
        assert_eq!(rx.recv().unwrap(), "resumed");
        assert_eq!(rx.recv().unwrap(), "on");
        job.join().unwrap();
        assert!(!pause.asked());
    }

    #[test]
    fn a_cancelled_paused_job_stops_without_going_on() {
        let pause = Arc::new(Pause::default());
        let cancel = Arc::new(AtomicBool::new(false));
        pause.ask();
        let (tx, rx) = channel();
        let job = {
            let (pause, cancel) = (pause.clone(), cancel.clone());
            std::thread::spawn(move || {
                let went_on = pause.point(
                    &cancel,
                    || tx.send("paused").unwrap(),
                    || tx.send("resumed").unwrap(),
                );
                tx.send(if went_on { "on" } else { "stopped" }).unwrap();
            })
        };
        assert_eq!(rx.recv().unwrap(), "paused");
        cancel.store(true, Ordering::Relaxed);
        pause.wake();
        assert_eq!(rx.recv().unwrap(), "stopped");
        job.join().unwrap();
    }

    #[test]
    fn refusals_read_as_the_typescript_engine_words_them() {
        let e = not_pausable("step");
        assert_eq!(e.code, "INVALID_INPUT");
        assert_eq!(e.message, "A step being applied cannot be paused.");
        assert_eq!(e.fix, "Let it finish, or cancel it.");
        let e = job_paused();
        assert_eq!(e.code, "JOB_PAUSED");
        assert_eq!(
            e.fix,
            "Resume or cancel the paused job in the Jobs panel, then try again."
        );
    }
}
