//! Play queue. `items` is always the actual play order (what the UI shows as "Up Next").
//! Shuffle physically reorders the upcoming items, Apple Music style, and remembers the
//! original order so turning shuffle off restores it.

use serde::{Deserialize, Serialize};

use crate::library::Track;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Repeat {
    Off,
    All,
    One,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct QueueItem {
    pub qid: u64,
    pub track: Track,
}

pub struct Queue {
    pub items: Vec<QueueItem>,
    pub current: Option<usize>,
    pub shuffle: bool,
    pub repeat: Repeat,
    unshuffled: Vec<u64>,
    next_qid: u64,
    rng: u64,
}

impl Queue {
    pub fn new() -> Self {
        let seed = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(0x9E3779B97F4A7C15)
            | 1;
        Self { items: vec![], current: None, shuffle: false, repeat: Repeat::Off, unshuffled: vec![], next_qid: 1, rng: seed }
    }

    fn rand(&mut self) -> u64 {
        // xorshift64*
        self.rng ^= self.rng >> 12;
        self.rng ^= self.rng << 25;
        self.rng ^= self.rng >> 27;
        self.rng.wrapping_mul(0x2545F4914F6CDD1D)
    }

    fn shuffle_range(&mut self, from: usize) {
        let n = self.items.len();
        if n <= from + 1 {
            return;
        }
        for i in (from + 1..n).rev() {
            // Fisher-Yates over (from, n): the item at `from` never moves.
            let j = from + 1 + (self.rand() % (i - from) as u64) as usize;
            self.items.swap(i, j);
        }
    }

    fn make_items(&mut self, tracks: Vec<Track>) -> Vec<QueueItem> {
        tracks
            .into_iter()
            .map(|track| {
                let qid = self.next_qid;
                self.next_qid += 1;
                QueueItem { qid, track }
            })
            .collect()
    }

    pub fn current_item(&self) -> Option<&QueueItem> {
        self.current.and_then(|i| self.items.get(i))
    }

    pub fn index_of(&self, qid: u64) -> Option<usize> {
        self.items.iter().position(|i| i.qid == qid)
    }

    /// Replace the queue and select `start`.
    pub fn replace(&mut self, tracks: Vec<Track>, start: usize) {
        self.items = self.make_items(tracks);
        self.unshuffled = self.items.iter().map(|i| i.qid).collect();
        self.current = if self.items.is_empty() { None } else { Some(start.min(self.items.len() - 1)) };
        if self.shuffle {
            if let Some(c) = self.current {
                self.items.swap(0, c);
                self.current = Some(0);
                self.shuffle_range(0);
            }
        }
    }

    /// Insert after the current item (`play_next`) or append at the end.
    pub fn add(&mut self, tracks: Vec<Track>, play_next: bool) {
        let new = self.make_items(tracks);
        let restore_at = if play_next {
            self.current_item()
                .and_then(|c| self.unshuffled.iter().position(|&q| q == c.qid))
                .map_or(0, |i| i + 1)
        } else { self.unshuffled.len() };
        self.unshuffled.splice(restore_at..restore_at, new.iter().map(|i| i.qid));
        let at = if play_next { self.current.map_or(0, |c| c + 1) } else { self.items.len() };
        let at = at.min(self.items.len());
        self.items.splice(at..at, new);
        if self.current.is_none() && !self.items.is_empty() {
            self.current = Some(0);
        }
    }

    pub fn remove(&mut self, qid: u64) {
        let Some(idx) = self.index_of(qid) else { return };
        self.items.remove(idx);
        self.unshuffled.retain(|&q| q != qid);
        self.current = match self.current {
            Some(c) if idx < c => Some(c - 1),
            // The playing item was removed: `current` now names its successor (the item
            // that slid into its slot), wrapping only when repeat is on.
            Some(c) if idx == c => {
                if idx < self.items.len() {
                    Some(idx)
                } else if self.repeat != Repeat::Off && !self.items.is_empty() {
                    Some(0)
                } else {
                    None
                }
            }
            other => other,
        };
    }

    pub fn move_item(&mut self, from: usize, to: usize) {
        if from >= self.items.len() || to >= self.items.len() || from == to {
            return;
        }
        let cur_qid = self.current_item().map(|i| i.qid);
        let item = self.items.remove(from);
        self.items.insert(to, item);
        self.current = cur_qid.and_then(|q| self.index_of(q));
        if !self.shuffle {
            self.unshuffled = self.items.iter().map(|i| i.qid).collect();
        } else {
            // A manual move also applies to the restore order, relative to its new
            // neighbour; unrelated shuffled entries keep their original positions.
            let moved = self.items[to].qid;
            self.unshuffled.retain(|&q| q != moved);
            let before = self.items.get(to + 1).map(|i| i.qid);
            let at = before.and_then(|q| self.unshuffled.iter().position(|&id| id == q))
                .unwrap_or(self.unshuffled.len());
            self.unshuffled.insert(at, moved);
        }
    }

    pub fn clear(&mut self) {
        self.items.clear();
        self.unshuffled.clear();
        self.current = None;
    }

    pub fn set_shuffle(&mut self, on: bool) {
        if on == self.shuffle {
            return;
        }
        self.shuffle = on;
        if on {
            self.unshuffled = self.items.iter().map(|i| i.qid).collect();
            // Keep the current item in place and shuffle everything after it.
            let from = self.current.unwrap_or(0);
            self.shuffle_range(from);
        } else {
            let cur_qid = self.current_item().map(|i| i.qid);
            let order = &self.unshuffled;
            self.items.sort_by_key(|i| order.iter().position(|&q| q == i.qid).unwrap_or(usize::MAX));
            self.current = cur_qid.and_then(|q| self.index_of(q));
        }
    }

    /// Index that follows `idx`. `manual` = user pressed next (ignores repeat-one).
    pub fn next_after(&self, idx: usize, manual: bool) -> Option<usize> {
        if self.items.is_empty() {
            return None;
        }
        if self.repeat == Repeat::One && !manual {
            return Some(idx);
        }
        if idx + 1 < self.items.len() {
            Some(idx + 1)
        } else if self.repeat != Repeat::Off {
            Some(0)
        } else {
            None
        }
    }

    pub fn prev_before(&self, idx: usize) -> Option<usize> {
        if idx > 0 {
            Some(idx - 1)
        } else if self.repeat != Repeat::Off && !self.items.is_empty() {
            Some(self.items.len() - 1)
        } else {
            None
        }
    }
}
