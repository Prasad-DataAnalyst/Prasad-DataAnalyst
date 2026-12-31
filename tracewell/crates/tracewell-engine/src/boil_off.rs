//! Boil-off (SAD decision D-56), as the Reader of the TypeScript src/steps/boil-off.ts: how much LNG
//! was lost from one reading of the tanks to the next, or over the passage in a row, per day, as a
//! share of a base, and against what was guaranteed. Every cell is taken to m³ or t and to days by
//! the unit registry's factors, and the operations run in the order boil-off.ts writes them, so
//! both engines give the same bits: the rows of a series are added up here, one after another,
//! because the window functions of SQL add them in another order. The views and the summary call it
//! as tw_boil_off, with the rows of a whole series at a time.

use crate::error::Result;
use crate::steps::{Method, conversion_method};
use crate::units::unit_at;
use duckdb::Connection;
use duckdb::arrow::array::{Array, ArrayRef, AsArray, Float64Builder, ListArray, RecordBatch};
use duckdb::arrow::buffer::OffsetBuffer;
use duckdb::arrow::datatypes::{DataType, Field, Float64Type};
use duckdb::vscalar::{ArrowFunctionSignature, VArrowScalar};
use std::error::Error;
use std::sync::Arc;

/// What a cell of a row is read for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Cell {
    /// When the reading was taken or the passage started, in milliseconds since 1970.
    Time,
    /// When the passage ended.
    End,
    /// The quantity in the tanks, or the one before the passage.
    Quantity,
    /// The quantity after the passage.
    After,
    Duration,
    Added,
    Removed,
    Base,
    Limit,
    Uncounted,
}

/// Every cell a step may read, whose place in this list stands for it in SQL.
pub const CELLS: [Cell; 10] = [
    Cell::Time,
    Cell::End,
    Cell::Quantity,
    Cell::After,
    Cell::Duration,
    Cell::Added,
    Cell::Removed,
    Cell::Base,
    Cell::Limit,
    Cell::Uncounted,
];

/// What tw_boil_off is given of a row: its ID, then its CELLS, with NaN for one that is empty or
/// that the step does not read.
const WIDTH: usize = 1 + CELLS.len();

/// What a rate is a share of.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Base {
    None,
    Typed(f64),
    Column,
    /// The first reading of the series, or the quantity before the passage.
    First,
}

/// What is guaranteed per day: a share of the base in %, or an amount; typed, or in a column.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Limit {
    pub share: bool,
    pub typed: Option<f64>,
}

/// The settings a boil-off is calculated with.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Settings {
    /// Each row is a passage of its own, not a reading that follows another.
    pub passages: bool,
    /// The amounts are masses in t, not volumes in m³.
    pub mass: bool,
    pub base: Base,
    pub limit: Option<Limit>,
    /// The place in the registry of the unit of each of CELLS; None for a time, which has none, and
    /// for a cell the step does not read.
    pub units: [Option<usize>; CELLS.len()],
}

/// What a boil-off step may calculate for each row, in the order a form lists it
/// (BOIL_OFF_OUTPUTS).
pub const OUTPUTS: [&str; 13] = [
    "boil_off",
    "days",
    "per_day",
    "rate",
    "guaranteed",
    "excess",
    "total_boil_off",
    "total_days",
    "mean_per_day",
    "mean_rate",
    "total_guaranteed",
    "total_excess",
    "last_reading",
];

/// The place of a value in OUTPUTS.
pub fn place_of(output: &str) -> usize {
    OUTPUTS.iter().position(|o| *o == output).unwrap_or(0)
}

/// The first values of OUTPUTS, those of the time from one reading to the next or of a passage.
const INTERVAL: usize = 6;
const LAST_READING: usize = OUTPUTS.len() - 1;

const MS_PER_DAY: f64 = 86_400_000.0;
/// What two times may be apart as doubles add them, in days: a time not counted past it is too long.
const TIME_ROUNDING: f64 = 1e-9;

/// What keeps a row from a value it should have (BoilOffGapReason).
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Gap {
    /// The cell that is empty.
    Missing(Cell),
    /// The cell whose value cannot be, and the value in its column's unit.
    Impossible(Cell, f64),
    /// The passage ends before it starts.
    Backwards,
    /// The time that does not count, in days, which is longer than the time there was.
    Uncounted(f64),
    /// No time passed, so there is a boil-off but none per day.
    NoTime,
}

/// The reasons of a gap, in the order a summary lists them.
pub const REASONS: [&str; 5] = ["missing", "impossible", "backwards", "uncounted", "no_time"];

impl Gap {
    /// The place of its reason in REASONS.
    pub fn reason(self) -> usize {
        match self {
            Gap::Missing(_) => 0,
            Gap::Impossible(..) => 1,
            Gap::Backwards => 2,
            Gap::Uncounted(_) => 3,
            Gap::NoTime => 4,
        }
    }

    pub fn cell(self) -> Option<Cell> {
        match self {
            Gap::Missing(cell) | Gap::Impossible(cell, _) => Some(cell),
            Gap::Uncounted(_) => Some(Cell::Uncounted),
            Gap::Backwards | Gap::NoTime => None,
        }
    }

    pub fn value(self) -> Option<f64> {
        match self {
            Gap::Impossible(_, x) | Gap::Uncounted(x) => Some(x),
            Gap::Missing(_) | Gap::Backwards | Gap::NoTime => None,
        }
    }

    /// The gap that these three say; None for a reason that is not one of REASONS.
    fn of(reason: usize, cell: usize, value: f64) -> Option<Gap> {
        let cell = CELLS.get(cell).copied();
        Some(match reason {
            0 => Gap::Missing(cell?),
            1 => Gap::Impossible(cell?, value),
            2 => Gap::Backwards,
            3 => Gap::Uncounted(value),
            4 => Gap::NoTime,
            _ => return None,
        })
    }
}

/// A gap and the row of the cell at fault, which may be an earlier one than the row that lacks the
/// value.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Fault {
    pub row: i64,
    pub gap: Gap,
}

/// An amount in the unit it is calculated in, or what keeps it from being known.
type Amount = std::result::Result<f64, Fault>;

/// What a row is to a step.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    /// No reading, as it has no time or no usable quantity.
    None,
    /// The first reading of its series.
    First,
    /// A reading with one before it, or a passage.
    Interval,
}
const KINDS: [Kind; 3] = [Kind::None, Kind::First, Kind::Interval];

/// What tw_boil_off answers for a row.
#[derive(Clone, Debug, PartialEq)]
pub struct Answer {
    pub row: i64,
    /// In the order of OUTPUTS; the last is 1 for the last reading of its series.
    pub values: [Option<f64>; OUTPUTS.len()],
    pub kind: Kind,
    /// The totals of the series cannot be known from this reading on.
    pub no_totals: bool,
    /// The first thing that keeps the row from having every value its settings call for.
    pub fault: Option<Fault>,
    /// For a reading of a step that reads stated times: the days since the reading before.
    pub between: Option<f64>,
}

/// Where the numbers of an answer hold what is not one of its values: its row, before them; after
/// them its kind, 1 when its totals are not known, one more than the reason of its gap or 0, the
/// row, the cell and the value at fault, and the days since the reading before.
const VALUES: usize = 1;
const KIND: usize = VALUES + OUTPUTS.len();
const NO_TOTALS: usize = KIND + 1;
const REASON: usize = KIND + 2;
const AT_ROW: usize = KIND + 3;
const AT_CELL: usize = KIND + 4;
const VALUE: usize = KIND + 5;
const BETWEEN: usize = KIND + 6;
pub const ANSWERS: usize = KIND + 7;

/// The numbers of an answer that hold a row's ID and the values of `outputs`, in that order.
pub fn asked(outputs: &[&str]) -> Vec<usize> {
    let values = outputs.iter().map(|o| VALUES + place_of(o));
    std::iter::once(0).chain(values).collect()
}

fn not_negative(x: f64) -> bool {
    x >= 0.0
}

fn positive(x: f64) -> bool {
    x > 0.0
}

/// A value a row can have: a finite number, and never minus zero.
fn finite(x: f64) -> Option<f64> {
    x.is_finite().then_some(x + 0.0)
}

/// An amount where it is known; a sum past the largest number is not.
fn known(x: Amount) -> Option<f64> {
    x.ok().and_then(finite)
}

impl Answer {
    fn of(row: &[f64], kind: Kind) -> Answer {
        Answer {
            row: row[0] as i64,
            values: [None; OUTPUTS.len()],
            kind,
            no_totals: false,
            fault: None,
            between: None,
        }
    }

    fn numbers(&self) -> [Option<f64>; ANSWERS] {
        let mut out = [None; ANSWERS];
        out[0] = Some(self.row as f64);
        out[VALUES..KIND].copy_from_slice(&self.values);
        out[KIND] = KINDS.iter().position(|k| *k == self.kind).map(|k| k as f64);
        out[NO_TOTALS] = Some(f64::from(u8::from(self.no_totals)));
        out[REASON] = Some(0.0);
        if let Some(Fault { row, gap }) = self.fault {
            out[REASON] = Some((gap.reason() + 1) as f64);
            out[AT_ROW] = Some(row as f64);
            out[AT_CELL] = gap.cell().map(|c| c as usize as f64);
            out[VALUE] = gap.value();
        }
        out[BETWEEN] = self.between;
        out
    }

    /// The answer whose ANSWERS numbers are the columns of `row`.
    pub fn read(row: &duckdb::Row) -> duckdb::Result<Answer> {
        let mut numbers = [None; ANSWERS];
        for (i, x) in numbers.iter_mut().enumerate() {
            *x = row.get(i)?;
        }
        let number = |i: usize| numbers[i].unwrap_or_default();
        let gap = (number(REASON) as usize)
            .checked_sub(1)
            .and_then(|reason| Gap::of(reason, number(AT_CELL) as usize, number(VALUE)));
        Ok(Answer {
            row: number(0) as i64,
            values: std::array::from_fn(|i| numbers[VALUES + i]),
            kind: KINDS[(number(KIND) as usize).min(KINDS.len() - 1)],
            no_totals: number(NO_TOTALS) == 1.0,
            fault: gap.map(|gap| Fault {
                row: number(AT_ROW) as i64,
                gap,
            }),
            between: numbers[BETWEEN],
        })
    }
}

/// Amounts added up row by row; one that is not known keeps the sum from being known (Sum).
#[derive(Default)]
struct Sum {
    sum: f64,
    fault: Option<Fault>,
}

impl Sum {
    fn add(&mut self, x: Amount) {
        match x {
            Ok(x) => self.sum += x,
            Err(fault) => {
                self.fault.get_or_insert(fault);
            }
        }
    }

    fn amount(&self) -> Amount {
        self.fault.map_or(Ok(self.sum), Err)
    }
}

/// What happened since the reading before, over the rows read since (Meanwhile).
#[derive(Default)]
struct Meanwhile {
    moved: Sum,
    stated: Sum,
    uncounted: Sum,
}

/// What a reading's values since the first one of its series are made from.
struct Totals {
    moved: Sum,
    stated: Sum,
    guaranteed: Option<f64>,
    excess: Option<f64>,
}

/// A row with a usable quantity.
#[derive(Clone, Copy)]
struct Reading {
    row: i64,
    ms: f64,
    quantity: f64,
}

/// Calculates the rows of a step (Reader).
struct Calculator {
    settings: Settings,
    /// What takes each of CELLS to the unit it is calculated in; None for one that has none.
    methods: [Option<Method>; CELLS.len()],
}

impl Calculator {
    fn new(settings: Settings) -> Result<Calculator> {
        let amount = if settings.mass { "t" } else { "m3" };
        let per_day = format!("{amount}/d");
        let mut methods = [const { None }; CELLS.len()];
        for (cell, method) in CELLS.into_iter().zip(&mut methods) {
            let Some(unit) = settings.units[cell as usize].and_then(unit_at) else {
                continue;
            };
            let to = match cell {
                Cell::Duration | Cell::Uncounted => "d",
                Cell::Limit if settings.limit.is_some_and(|l| l.share) => "%/d",
                Cell::Limit => &per_day,
                _ => amount,
            };
            *method = Some(conversion_method(&unit.code, to)?);
        }
        Ok(Calculator { settings, methods })
    }

    fn reads(&self, cell: Cell) -> bool {
        self.settings.units[cell as usize].is_some()
    }

    /// A cell of `row` where `holds` allows its value; an empty one is `empty`, or else not known.
    fn cell(&self, row: &[f64], cell: Cell, holds: fn(f64) -> bool, empty: Option<f64>) -> Amount {
        let raw = row[1 + cell as usize];
        let fault = |gap| Fault {
            row: row[0] as i64,
            gap,
        };
        if raw.is_nan() {
            return empty.ok_or_else(|| fault(Gap::Missing(cell)));
        }
        let x = self.methods[cell as usize]
            .as_ref()
            .map_or(raw, |m| m.apply(raw));
        if x.is_finite() && holds(x) {
            Ok(x)
        } else {
            Err(fault(Gap::Impossible(cell, raw)))
        }
    }

    fn time(&self, row: &[f64], cell: Cell) -> Amount {
        self.cell(row, cell, |_| true, None)
    }

    /// Adds what a row says happened since the row before it.
    fn happened(&self, since: &mut Meanwhile, row: &[f64]) {
        if self.reads(Cell::Added) {
            since
                .moved
                .add(self.cell(row, Cell::Added, not_negative, Some(0.0)));
        }
        if self.reads(Cell::Removed) {
            let removed = self.cell(row, Cell::Removed, not_negative, Some(0.0));
            since.moved.add(removed.map(|x| -x));
        }
        if self.reads(Cell::Duration) {
            since
                .stated
                .add(self.cell(row, Cell::Duration, not_negative, None));
        }
        if self.reads(Cell::Uncounted) {
            since
                .uncounted
                .add(self.cell(row, Cell::Uncounted, not_negative, Some(0.0)));
        }
    }

    /// What the rate of an interval that ends in `row` is a share of; `first` is the first reading,
    /// and its row.
    fn base(&self, row: &[f64], first: (i64, Amount)) -> Option<Amount> {
        match self.settings.base {
            Base::None => None,
            Base::Typed(x) => Some(Ok(x)),
            Base::Column => Some(self.cell(row, Cell::Base, positive, None)),
            Base::First => Some(first.1.and_then(|quantity| {
                if quantity == 0.0 {
                    Err(Fault {
                        row: first.0,
                        gap: Gap::Impossible(Cell::Quantity, 0.0),
                    })
                } else {
                    Ok(quantity)
                }
            })),
        }
    }

    /// What is guaranteed per day in an interval that ends in `row`.
    fn allowed(&self, row: &[f64], base: Option<Amount>) -> Option<Amount> {
        let limit = self.settings.limit?;
        let x = match limit.typed {
            Some(x) => Ok(x),
            None => self.cell(row, Cell::Limit, not_negative, None),
        };
        match x {
            Ok(x) if limit.share => base.map(|base| base.map(|base| base * x / 100.0)),
            x => Some(x),
        }
    }

    /// The time of an interval that does count, when no more of it does not than there was.
    fn counted(row: &[f64], days: f64, uncounted: f64) -> Amount {
        let counted = days - uncounted;
        if counted >= 0.0 {
            return Ok(counted);
        }
        if counted > -TIME_ROUNDING {
            return Ok(0.0);
        }
        Err(Fault {
            row: row[0] as i64,
            gap: Gap::Uncounted(uncounted.min(f64::MAX)),
        })
    }

    /// Fills in the values of an interval that ends in `row`, and the first thing that keeps it
    /// from having them all.
    fn interval(
        &self,
        answer: &mut Answer,
        row: &[f64],
        lost: Amount,
        days: Amount,
        base: Option<Amount>,
        uncounted: Amount,
    ) {
        let allowed = self.allowed(row, base);
        let mut fault = lost
            .err()
            .or(days.err())
            .or(base.and_then(std::result::Result::err))
            .or(allowed.and_then(std::result::Result::err))
            .or(uncounted.err());
        let boil_off = known(lost);
        let time = known(days);
        let per_day = boil_off
            .zip(time.filter(|t| *t != 0.0))
            .and_then(|(lost, time)| finite(lost / time));
        let share_of = base.and_then(std::result::Result::ok);
        let rate = per_day
            .zip(share_of)
            .and_then(|(per_day, base)| finite(per_day * 100.0 / base));
        let (mut guaranteed, mut excess) = (None, None);
        if let (Some(Ok(allowed)), Some(time), Ok(uncounted)) = (allowed, time, uncounted) {
            match Self::counted(row, time, uncounted) {
                Err(too_long) => {
                    fault.get_or_insert(too_long);
                }
                Ok(counted) => {
                    guaranteed = finite(allowed * counted);
                    // All of it counts, or the excess over the whole time in proportion to the time
                    // that counts.
                    excess = boil_off.and_then(|lost| {
                        finite(if uncounted == 0.0 || time == 0.0 {
                            lost - allowed * time
                        } else {
                            (lost - allowed * time) * counted / time
                        })
                    });
                }
            }
        }
        let at = |gap| Fault {
            row: row[0] as i64,
            gap,
        };
        if time == Some(0.0) {
            fault.get_or_insert(at(Gap::NoTime));
        }
        let lacks = boil_off.is_none()
            || per_day.is_none()
            || (base.is_some() && rate.is_none())
            || (allowed.is_some() && (guaranteed.is_none() || excess.is_none()));
        if lacks {
            // Past the largest number, when nothing else is wrong.
            let raw = row[1 + Cell::Quantity as usize];
            let raw = if raw.is_nan() { 0.0 } else { raw };
            fault.get_or_insert(at(Gap::Impossible(Cell::Quantity, raw)));
        }
        answer.fault = fault;
        answer.values[..INTERVAL]
            .copy_from_slice(&[boil_off, time, per_day, rate, guaranteed, excess]);
    }

    /// Fills in the values of a reading since the first one of its series.
    fn totals(
        &self,
        answer: &mut Answer,
        first: &Reading,
        reading: &Reading,
        base: Option<Amount>,
        total: &mut Totals,
    ) {
        let lost = known(total.moved.amount())
            .and_then(|moved| finite(first.quantity - reading.quantity + moved));
        let days = if self.reads(Cell::Duration) {
            known(total.stated.amount())
        } else {
            Some((reading.ms - first.ms) / MS_PER_DAY)
        };
        let per_day = lost
            .zip(days.filter(|d| *d != 0.0))
            .and_then(|(lost, days)| finite(lost / days));
        let rate = per_day
            .zip(base.and_then(std::result::Result::ok))
            .and_then(|(per_day, base)| finite(per_day * 100.0 / base));
        let add = |sum: Option<f64>, output: &str| {
            sum.zip(answer.values[place_of(output)])
                .and_then(|(sum, x)| finite(sum + x))
        };
        total.guaranteed = add(total.guaranteed, "guaranteed");
        total.excess = add(total.excess, "excess");
        answer.values[INTERVAL..LAST_READING].copy_from_slice(&[
            lost,
            days,
            per_day,
            rate,
            total.guaranteed,
            total.excess,
        ]);
        let against =
            self.settings.limit.is_some() && (total.guaranteed.is_none() || total.excess.is_none());
        answer.no_totals = lost.is_none() || days.is_none() || against;
    }

    /// Reads one series, whose rows come in any order.
    fn series(&self, rows: &[&[f64]]) -> Vec<Answer> {
        let mut answers = Vec::with_capacity(rows.len());
        let mut timed = Vec::with_capacity(rows.len());
        for row in rows {
            match self.time(row, Cell::Time) {
                Ok(ms) => timed.push((ms, *row)),
                Err(fault) => {
                    let mut answer = Answer::of(row, Kind::None);
                    answer.fault = Some(fault);
                    answers.push(answer);
                }
            }
        }
        timed.sort_by(|(a, x), (b, y)| a.total_cmp(b).then(x[0].total_cmp(&y[0])));
        // The first reading, the one before, and the place of its answer.
        let mut read: Option<(Reading, Reading, usize)> = None;
        let mut since = Meanwhile::default();
        let mut total = Totals {
            moved: Sum::default(),
            stated: Sum::default(),
            guaranteed: Some(0.0),
            excess: Some(0.0),
        };
        for (ms, row) in timed {
            self.happened(&mut since, row);
            let quantity = match self.cell(row, Cell::Quantity, not_negative, None) {
                Ok(quantity) => quantity,
                Err(fault) => {
                    let mut answer = Answer::of(row, Kind::None);
                    answer.fault = Some(fault);
                    answers.push(answer);
                    continue;
                }
            };
            let reading = Reading {
                row: row[0] as i64,
                ms,
                quantity,
            };
            let Meanwhile {
                moved,
                stated,
                uncounted,
            } = std::mem::take(&mut since);
            let first = match read {
                None => {
                    answers.push(Answer::of(row, Kind::First));
                    reading
                }
                Some((first, before, _)) => {
                    let mut answer = Answer::of(row, Kind::Interval);
                    let between = (ms - before.ms) / MS_PER_DAY;
                    let lost = moved
                        .amount()
                        .map(|moved| before.quantity - quantity + moved);
                    let base = self.base(row, (first.row, Ok(first.quantity)));
                    let days = if self.reads(Cell::Duration) {
                        answer.between = Some(between);
                        stated.amount()
                    } else {
                        Ok(between)
                    };
                    self.interval(&mut answer, row, lost, days, base, uncounted.amount());
                    total.moved.add(moved.amount());
                    total.stated.add(stated.amount());
                    self.totals(&mut answer, &first, &reading, base, &mut total);
                    answers.push(answer);
                    first
                }
            };
            read = Some((first, reading, answers.len() - 1));
        }
        if let Some((_, _, last)) = read {
            answers[last].values[LAST_READING] = Some(1.0);
        }
        answers
    }

    /// Reads the passage in a row.
    fn passage(&self, row: &[f64]) -> Answer {
        let mut since = Meanwhile::default();
        self.happened(&mut since, row);
        let from = self.cell(row, Cell::Quantity, not_negative, None);
        let to = self.cell(row, Cell::After, not_negative, None);
        let lost = from
            .and_then(|from| to.and_then(|to| since.moved.amount().map(|moved| from - to + moved)));
        let days = if self.reads(Cell::Duration) {
            since.stated.amount()
        } else {
            self.time(row, Cell::Time).and_then(|began| {
                let ended = self.time(row, Cell::End)?;
                if ended < began {
                    return Err(Fault {
                        row: row[0] as i64,
                        gap: Gap::Backwards,
                    });
                }
                Ok((ended - began) / MS_PER_DAY)
            })
        };
        let mut answer = Answer::of(row, Kind::Interval);
        let base = self.base(row, (answer.row, from));
        let uncounted = since.uncounted.amount();
        self.interval(&mut answer, row, lost, days, base, uncounted);
        answer
    }

    fn answers(&self, rows: &[&[f64]]) -> Vec<Answer> {
        if self.settings.passages {
            rows.iter().map(|row| self.passage(row)).collect()
        } else {
            self.series(rows)
        }
    }
}

// ---------------------------------------------------------------------------------------------
// tw_boil_off(settings, asked, rows): the constants of Settings, the places of the numbers asked of
// each answer, and the rows of a series, each an array of WIDTH numbers. It answers with a list of
// the numbers asked for each of the rows.

/// The constants before the units of the cells.
const CONSTANTS: usize = 6;

impl Settings {
    /// The settings as the numbers tw_boil_off is given; NaN stands for none.
    pub fn constants(&self) -> Vec<f64> {
        let none = f64::NAN;
        let (base, share_of) = match self.base {
            Base::None => (0.0, none),
            Base::Typed(x) => (1.0, x),
            Base::Column => (2.0, none),
            Base::First => (3.0, none),
        };
        let limit = match self.limit {
            None => 0.0,
            Some(Limit { share: true, .. }) => 1.0,
            Some(Limit { share: false, .. }) => 2.0,
        };
        let typed = self.limit.and_then(|l| l.typed);
        let flag = |b: bool| f64::from(u8::from(b));
        let mut out = vec![
            flag(self.passages),
            flag(self.mass),
            base,
            share_of,
            limit,
            typed.unwrap_or(none),
        ];
        out.extend(self.units.map(|u| u.map_or(none, |u| u as f64)));
        out
    }

    fn of(constants: &[f64]) -> Option<Settings> {
        if constants.len() != CONSTANTS + CELLS.len() {
            return None;
        }
        let some = |x: f64| (!x.is_nan()).then_some(x);
        Some(Settings {
            passages: constants[0] == 1.0,
            mass: constants[1] == 1.0,
            base: match constants[2] as usize {
                0 => Base::None,
                1 => Base::Typed(constants[3]),
                2 => Base::Column,
                _ => Base::First,
            },
            limit: (constants[4] != 0.0).then(|| Limit {
                share: constants[4] == 1.0,
                typed: some(constants[5]),
            }),
            units: std::array::from_fn(|i| some(constants[CONSTANTS + i]).map(|u| u as usize)),
        })
    }
}

fn list_of(item: DataType) -> DataType {
    DataType::List(Arc::new(Field::new("item", item, true)))
}

fn array_of(item: DataType, length: usize) -> DataType {
    DataType::new_fixed_size_list(item, length as i32, true)
}

/// The numbers of the first list of an argument, which every call gives as a constant.
fn constant(column: &ArrayRef) -> Option<Vec<f64>> {
    let first = column.as_list_opt::<i32>()?.value(0);
    Some(first.as_primitive_opt::<Float64Type>()?.values().to_vec())
}

struct BoilOff;

impl VArrowScalar for BoilOff {
    type State = ();

    fn invoke(_: &(), batch: RecordBatch) -> std::result::Result<Arc<dyn Array>, Box<dyn Error>> {
        let numbers = DataType::Float64;
        let groups = batch.num_rows();
        if groups == 0 {
            return Ok(duckdb::arrow::array::new_null_array(
                &list_of(list_of(numbers)),
                0,
            ));
        }
        let unreadable = "tw_boil_off takes its settings, the numbers asked and lists of rows";
        let settings = constant(batch.column(0)).and_then(|c| Settings::of(&c));
        let calculator = Calculator::new(settings.ok_or(unreadable)?).map_err(|e| e.message)?;
        let asked = constant(batch.column(1)).ok_or(unreadable)?;
        let asked: Vec<usize> = asked.iter().map(|i| *i as usize).collect();
        if asked.iter().any(|i| *i >= ANSWERS) {
            return Err(unreadable.into());
        }
        let lists = batch.column(2).as_list_opt::<i32>().ok_or(unreadable)?;
        let rows = lists.values().as_fixed_size_list_opt().ok_or(unreadable)?;
        let cells = rows.values().as_primitive_opt::<Float64Type>();
        let cells = cells.ok_or(unreadable)?.values();
        let mut out = Float64Builder::with_capacity(rows.len() * asked.len());
        let mut answered = Vec::with_capacity(groups);
        for group in lists.value_offsets().windows(2) {
            let of = &cells[group[0] as usize * WIDTH..group[1] as usize * WIDTH];
            let of: Vec<&[f64]> = of.chunks_exact(WIDTH).collect();
            let answers = calculator.answers(&of);
            for answer in &answers {
                let numbers = answer.numbers();
                for i in &asked {
                    out.append_option(numbers[*i]);
                }
            }
            answered.push(answers.len());
        }
        let each = OffsetBuffer::from_repeated_length(asked.len(), answered.iter().sum());
        let item = Arc::new(Field::new("item", numbers, true));
        let answers = ListArray::try_new(item, each, Arc::new(out.finish()), None)?;
        let item = Arc::new(Field::new("item", answers.data_type().clone(), true));
        let groups = OffsetBuffer::from_lengths(answered);
        Ok(Arc::new(ListArray::try_new(
            item,
            groups,
            Arc::new(answers),
            None,
        )?))
    }

    fn signatures() -> Vec<ArrowFunctionSignature> {
        let numbers = list_of(DataType::Float64);
        let rows = list_of(array_of(DataType::Float64, WIDTH));
        vec![ArrowFunctionSignature::exact(
            vec![numbers.clone(), numbers.clone(), rows],
            list_of(numbers),
        )]
    }
}

pub fn register(conn: &Connection) -> duckdb::Result<()> {
    conn.register_scalar_function::<BoilOff>("tw_boil_off")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::units::place_of as unit_place;

    const DAY: f64 = MS_PER_DAY;
    /// The gross capacity of the *Golar Winter*, whose charter party guarantees 0.15 % of it per day
    /// laden and 0.125 % in ballast.
    const CAPACITY: f64 = 138_249.5;

    fn settings(passages: bool, reads: &[(Cell, &str)]) -> Settings {
        let mut units = [None; CELLS.len()];
        for (cell, unit) in reads {
            let place = unit_place(unit).unwrap_or_else(|| panic!("no unit {unit}"));
            units[*cell as usize] = Some(place);
        }
        Settings {
            passages,
            mass: false,
            base: Base::None,
            limit: None,
            units,
        }
    }

    /// A row of these cells, the others empty.
    fn row(id: i64, cells: &[(Cell, f64)]) -> Vec<f64> {
        let mut out = vec![f64::NAN; WIDTH];
        out[0] = id as f64;
        for (cell, x) in cells {
            out[1 + *cell as usize] = *x;
        }
        out
    }

    fn answers(settings: Settings, rows: &[Vec<f64>]) -> Vec<Answer> {
        let rows: Vec<&[f64]> = rows.iter().map(Vec::as_slice).collect();
        let mut out = Calculator::new(settings).expect("settings").answers(&rows);
        out.sort_by_key(|a| a.row);
        out
    }

    fn value(answer: &Answer, output: &str) -> Option<f64> {
        answer.values[place_of(output)]
    }

    fn each(answers: &[Answer], output: &str) -> Vec<Option<f64>> {
        answers.iter().map(|a| value(a, output)).collect()
    }

    const BEFORE_AND_AFTER: [(Cell, &str); 3] = [
        (Cell::Quantity, "m3"),
        (Cell::After, "m3"),
        (Cell::Duration, "d"),
    ];

    #[test]
    fn a_guarantee_is_the_published_amount_a_day() {
        let day = |share: f64, base: f64, before: f64, after: f64| {
            let of = Settings {
                base: Base::Typed(base),
                limit: Some(Limit {
                    share: true,
                    typed: Some(share),
                }),
                ..settings(true, &BEFORE_AND_AFTER)
            };
            let cells = [
                (Cell::Quantity, before),
                (Cell::After, after),
                (Cell::Duration, 1.0),
            ];
            answers(of, &[row(0, &cells)]).remove(0)
        };
        let laden = day(0.15, CAPACITY, 136_000.0, 135_800.0);
        assert_eq!(value(&laden, "guaranteed"), Some(207.37425));
        let ballast = day(0.125, CAPACITY, 3000.0, 2850.0);
        assert_eq!(value(&ballast, "guaranteed"), Some(172.811875));
        // CE Delft's tank of 10 000 m³ at 0.15 % per day loses 15 m³, whatever it holds.
        let tank = day(0.15, 10_000.0, 4000.0, 3985.0);
        assert_eq!(value(&tank, "per_day"), Some(15.0));
        assert_eq!(value(&tank, "rate"), Some(0.15));
        assert_eq!(value(&tank, "excess"), Some(0.0));
    }

    #[test]
    fn an_excess_counts_in_proportion_to_the_time_that_counts() {
        let mut of = settings(true, &BEFORE_AND_AFTER);
        of.units[Cell::Uncounted as usize] = unit_place("h");
        of.limit = Some(Limit {
            share: false,
            typed: Some(200.0),
        });
        let passage = |id: i64, off: f64| {
            row(
                id,
                &[
                    (Cell::Quantity, 140_000.0),
                    (Cell::After, 137_500.0),
                    (Cell::Duration, 10.0),
                    (Cell::Uncounted, off),
                ],
            )
        };
        let given = answers(
            of,
            &[
                passage(0, 48.0),
                passage(1, 240.0),
                passage(2, f64::NAN),
                passage(3, 241.0),
            ],
        );
        assert_eq!(
            each(&given, "guaranteed"),
            [Some(1600.0), Some(0.0), Some(2000.0), None]
        );
        assert_eq!(
            each(&given, "excess"),
            [Some(400.0), Some(0.0), Some(500.0), None]
        );
        let too_long = Fault {
            row: 3,
            gap: Gap::Uncounted(241.0 / 24.0),
        };
        assert_eq!(given[3].fault, Some(too_long));
        assert!(given[..3].iter().all(|a| a.fault.is_none()));
    }

    /// Four readings a day apart, given out of order: some of the cargo leaves in the second, and in
    /// the third, whose quantity is not read, more is put in than is taken out.
    fn log() -> (Settings, Vec<Vec<f64>>) {
        let mut of = settings(
            false,
            &[
                (Cell::Quantity, "m3"),
                (Cell::Added, "m3"),
                (Cell::Removed, "m3"),
            ],
        );
        of.base = Base::First;
        let rows = vec![
            row(0, &[(Cell::Time, 3.0 * DAY), (Cell::Quantity, 70_000.0)]),
            row(
                1,
                &[
                    (Cell::Time, 0.0),
                    (Cell::Quantity, 100_000.0),
                    (Cell::Added, 90_000.0),
                ],
            ),
            row(
                2,
                &[
                    (Cell::Time, 2.0 * DAY),
                    (Cell::Added, 500.0),
                    (Cell::Removed, 40.0),
                ],
            ),
            row(
                3,
                &[
                    (Cell::Time, DAY),
                    (Cell::Quantity, 69_850.0),
                    (Cell::Removed, 30_000.0),
                ],
            ),
        ];
        (of, rows)
    }

    #[test]
    fn a_reading_is_compared_with_the_one_before_it_whatever_the_order_of_the_rows() {
        let (of, rows) = log();
        let given = answers(of, &rows);
        let kinds: Vec<Kind> = given.iter().map(|a| a.kind).collect();
        assert_eq!(
            kinds,
            [Kind::Interval, Kind::First, Kind::None, Kind::Interval]
        );
        assert_eq!(
            each(&given, "boil_off"),
            [Some(310.0), None, None, Some(150.0)]
        );
        assert_eq!(each(&given, "days"), [Some(2.0), None, None, Some(1.0)]);
        assert_eq!(
            each(&given, "total_boil_off"),
            [Some(460.0), None, None, Some(150.0)]
        );
        assert_eq!(each(&given, "rate"), [Some(0.155), None, None, Some(0.15)]);
        assert_eq!(each(&given, "last_reading"), [Some(1.0), None, None, None]);
        let not_read = Fault {
            row: 2,
            gap: Gap::Missing(Cell::Quantity),
        };
        assert_eq!(given[2].fault, Some(not_read));
    }

    #[test]
    fn a_cell_that_cannot_be_keeps_every_total_after_it_from_being_known() {
        let (of, mut rows) = log();
        rows[3][1 + Cell::Removed as usize] = -30_000.0;
        let given = answers(of, &rows);
        assert_eq!(each(&given, "boil_off"), [Some(310.0), None, None, None]);
        assert_eq!(each(&given, "total_boil_off"), [None; 4]);
        assert_eq!(
            each(&given, "total_days"),
            [Some(3.0), None, None, Some(1.0)]
        );
        assert!(given[0].no_totals && given[3].no_totals && !given[1].no_totals);
        let below_zero = Fault {
            row: 3,
            gap: Gap::Impossible(Cell::Removed, -30_000.0),
        };
        assert_eq!(given[3].fault, Some(below_zero));
        assert_eq!(given[0].fault, None);
    }

    #[test]
    fn sql_gives_the_same_answers_as_the_calculation() {
        let (mut of, rows) = log();
        of.limit = Some(Limit {
            share: true,
            typed: Some(0.15),
        });
        assert_eq!(Settings::of(&of.constants()), Some(of));
        let conn = Connection::open_in_memory().expect("open");
        register(&conn).expect("register");
        let numbers = |of: &[f64]| -> String {
            let items: Vec<String> = of.iter().map(|x| format!("'{x}'::DOUBLE")).collect();
            items.join(", ")
        };
        let cells: Vec<String> = rows
            .iter()
            .map(|r| format!("(array_value({}))", numbers(r)))
            .collect();
        let every: Vec<f64> = (0..ANSWERS).map(|i| i as f64).collect();
        let columns: Vec<String> = (1..=ANSWERS).map(|i| format!("v[{i}]")).collect();
        let sql = format!(
            "SELECT {} FROM (SELECT unnest(tw_boil_off([{}], [{}], list(c))) AS v \
             FROM (VALUES {}) t(c)) ORDER BY v[1]",
            columns.join(", "),
            numbers(&of.constants()),
            numbers(&every),
            cells.join(", ")
        );
        let mut query = conn.prepare(&sql).expect("prepare");
        let given: Vec<Answer> = query
            .query_map([], Answer::read)
            .expect("query")
            .map(|a| a.expect("row"))
            .collect();
        assert_eq!(given, answers(of, &rows));
        // No rows give no answers, and numbers that are no settings are refused.
        let of_none = |settings: &[f64]| {
            let sql = format!(
                "SELECT len(tw_boil_off([{}], [0::DOUBLE], []::DOUBLE[11][]))",
                numbers(settings)
            );
            conn.query_row(&sql, [], |r| r.get::<_, i64>(0))
        };
        assert_eq!(of_none(&of.constants()).expect("no rows"), 0);
        assert!(of_none(&[1.0]).is_err());
    }
}
