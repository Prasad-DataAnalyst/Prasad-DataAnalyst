//! How measurements are attributed to the equipment that emitted them (R1, FR-MET-03, SAD
//! decision D-38): the settings, as model/attribution.ts checks them, with the same rules and
//! messages; the arithmetic, as methane/attribution.ts works it out, to the same bits; and the
//! attribute job, which reads the rows as engine/attribution.ts reads them.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};

use serde_json::{Map, Value, json};

use crate::engine::{Dataset, Engine, role_columns_problem};
use crate::error::{EngineError, Result, Text};
use crate::geodesy::{PI, atan2, cos, sin};
use crate::import::quote_ident;
use crate::json::J;
use crate::methane::name_of;
use crate::parse::Kind;
use crate::tx;

/// The longest radius, in metres (MAX_ATTRIBUTION_RADIUS).
pub const MAX_ATTRIBUTION_RADIUS: f64 = 50_000.0;
/// The widest wind tolerance, in degrees either side (MAX_WIND_TOLERANCE).
pub const MAX_WIND_TOLERANCE: f64 = 90.0;

const KEYS: [&str; 3] = ["radius", "near", "windTolerance"];

/// Why a value is not an attribution's settings, or None when it is (attributionProblem).
pub fn settings_problem(v: &Value) -> Option<Text> {
    let Some(o) = v.as_object() else {
        return Some(tx!("the settings are not an object"));
    };
    let missing: Vec<&str> = KEYS
        .iter()
        .copied()
        .filter(|k| !o.contains_key(*k))
        .collect();
    if !missing.is_empty() {
        return Some(tx!("the settings have no {}", missing.join(", ")));
    }
    let mut extra: Vec<&String> = o.keys().filter(|k| !KEYS.contains(&k.as_str())).collect();
    extra.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    if !extra.is_empty() {
        let names: Vec<&str> = extra.iter().map(|k| k.as_str()).collect();
        return Some(tx!(
            "the settings have the unknown member {}",
            names.join(", ")
        ));
    }
    let finite = |k: &str| o[k].as_f64().filter(|x| x.is_finite());
    let Some(radius) = finite("radius").filter(|r| *r > 0.0 && *r <= MAX_ATTRIBUTION_RADIUS) else {
        return Some(tx!(
            "the radius is not a distance in metres greater than 0 and at most {}",
            MAX_ATTRIBUTION_RADIUS
        ));
    };
    let Some(near) = finite("near").filter(|n| *n >= 0.0 && *n <= MAX_ATTRIBUTION_RADIUS) else {
        return Some(tx!(
            "the near distance is not a distance in metres from 0 to {}",
            MAX_ATTRIBUTION_RADIUS
        ));
    };
    if near > radius {
        return Some(tx!("the near distance is greater than the radius"));
    }
    if !finite("windTolerance").is_some_and(|t| t > 0.0 && t <= MAX_WIND_TOLERANCE) {
        return Some(tx!(
            "the wind tolerance is not an angle in degrees greater than 0 and at most {}",
            MAX_WIND_TOLERANCE
        ));
    }
    None
}

/// Valid settings as a project records them, their members in their order (recordedAttribution).
pub fn recorded_settings(s: &Value) -> Value {
    let mut m = Map::new();
    for k in KEYS {
        m.insert(k.into(), s[k].clone());
    }
    Value::Object(m)
}

// ---------------------------------------------------------------------------------------------
// The arithmetic (methane/attribution.ts)
//
// Distances and bearings are worked out on the plane tangent to the WGS 84 ellipsoid at the
// measurement's point, with the ellipsoid's radii of curvature there, by the same operations in
// the same order as the TypeScript engine, and the sine, cosine and arctangent both engines
// compute to the same bits (decision D-15).

/// WGS 84: the semi-major axis in metres, the flattening and the square of the eccentricity.
const A: f64 = 6378137.0;
const F: f64 = 1.0 / 298.257223563;
const E2: f64 = F * (2.0 - F);
/// Metres in a degree of latitude where a degree is shortest, at the equator: a(1 − e²)·π/180.
const MIN_METRES_PER_DEGREE: f64 = (A * (1.0 - E2) * PI) / 180.0;
/// A place whose latitudes span more bands than this is checked for every measurement.
const MAX_PLACE_BANDS: i64 = 1024;

/// WGS 84 longitude and latitude.
pub type LonLat = [f64; 2];

/// A geometry's parts, each position as WGS 84 longitude and latitude (Part).
#[derive(Debug, Clone, PartialEq)]
pub enum Part {
    Point(LonLat),
    Line(Vec<LonLat>),
    Area(Vec<Vec<LonLat>>),
}

/// An object's member; of repeated keys the last, as JSON.parse keeps it.
fn member<'a>(o: &'a J, key: &str) -> Option<&'a J> {
    match o {
        J::Obj(m) => m.iter().rev().find(|(k, _)| k == key).map(|(_, v)| v),
        _ => None,
    }
}

fn items(v: Option<&J>) -> &[J] {
    match v {
        Some(J::Arr(a)) => a,
        _ => &[],
    }
}

fn lon_lat(p: &J) -> Option<LonLat> {
    match items(Some(p)) {
        [J::Num(x), J::Num(y), ..] if x.is_finite() && y.is_finite() => Some([*x, *y]),
        _ => None,
    }
}

fn positions(ps: &J) -> Vec<LonLat> {
    items(Some(ps)).iter().filter_map(lon_lat).collect()
}

fn line_into(ps: &J, out: &mut Vec<Part>) {
    let at = positions(ps);
    if !at.is_empty() {
        out.push(Part::Line(at));
    }
}

fn area_into(rs: &J, out: &mut Vec<Part>) {
    let rings: Vec<Vec<LonLat>> = items(Some(rs))
        .iter()
        .map(positions)
        .filter(|r| !r.is_empty())
        .collect();
    if !rings.is_empty() {
        out.push(Part::Area(rings));
    }
}

fn parts_into(g: &J, out: &mut Vec<Part>) {
    let coordinates = member(g, "coordinates");
    let Some(J::Str(kind)) = member(g, "type") else {
        return;
    };
    match kind.as_str() {
        "Point" => {
            if let Some(q) = coordinates.and_then(lon_lat) {
                out.push(Part::Point(q));
            }
        }
        "MultiPoint" => out.extend(
            items(coordinates)
                .iter()
                .filter_map(lon_lat)
                .map(Part::Point),
        ),
        "LineString" => {
            if let Some(c) = coordinates {
                line_into(c, out);
            }
        }
        "MultiLineString" => items(coordinates).iter().for_each(|l| line_into(l, out)),
        "Polygon" => {
            if let Some(c) = coordinates {
                area_into(c, out);
            }
        }
        "MultiPolygon" => items(coordinates).iter().for_each(|a| area_into(a, out)),
        "GeometryCollection" => items(member(g, "geometries"))
            .iter()
            .for_each(|m| parts_into(m, out)),
        _ => {}
    }
}

/// The points, lines and areas of a geometry, in document order, members of a collection
/// included; a position without a finite longitude and latitude is left out, and a part without a
/// position (partsOf).
pub fn parts_of(g: &J) -> Vec<Part> {
    let mut out = Vec::new();
    parts_into(g, &mut out);
    out
}

/// [west, south, east, north] of the parts' positions; None when they have none (boxOfParts).
pub fn box_of_parts(parts: &[Part]) -> Option<[f64; 4]> {
    let mut b: Option<[f64; 4]> = None;
    let mut add = |p: &LonLat| match &mut b {
        None => b = Some([p[0], p[1], p[0], p[1]]),
        Some(b) => {
            if p[0] < b[0] {
                b[0] = p[0];
            }
            if p[1] < b[1] {
                b[1] = p[1];
            }
            if p[0] > b[2] {
                b[2] = p[0];
            }
            if p[1] > b[3] {
                b[3] = p[1];
            }
        }
    };
    for part in parts {
        match part {
            Part::Point(p) => add(p),
            Part::Line(at) => at.iter().for_each(&mut add),
            Part::Area(rings) => rings.iter().flatten().for_each(&mut add),
        }
    }
    b
}

/// The plane tangent to the ellipsoid at a point: metres east per degree of longitude, north per
/// degree of latitude (Plane).
#[derive(Debug, Clone, Copy)]
pub struct Plane {
    pub lon: f64,
    pub lat: f64,
    pub kx: f64,
    pub ky: f64,
}

pub fn plane_at(lon: f64, lat: f64) -> Plane {
    let phi = (lat * PI) / 180.0;
    let s = sin(phi);
    let w = 1.0 - E2 * s * s;
    let root = w.sqrt();
    // The radii of curvature in the prime vertical and in the meridian.
    let n = A / root;
    let m = (A * (1.0 - E2)) / (w * root);
    Plane {
        lon,
        lat,
        kx: (PI / 180.0) * n * cos(phi),
        ky: (PI / 180.0) * m,
    }
}

/// A difference of longitudes brought within half a turn.
fn wrap(d: f64) -> f64 {
    if d > 180.0 {
        d - 360.0
    } else if d < -180.0 {
        d + 360.0
    } else {
        d
    }
}

/// The nearest point of a place to a plane's origin: its square distance, plane position and
/// longitude and latitude (Nearest).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Nearest {
    pub d2: f64,
    pub x: f64,
    pub y: f64,
    pub to: LonLat,
}

fn same(a: &LonLat, b: &LonLat) -> bool {
    a[0] == b[0] && a[1] == b[1]
}

/// Whether the plane's origin is inside an area, by the even-odd rule over all its rings' edges.
fn inside(rings: &[Vec<LonLat>], xy: &dyn Fn(&LonLat) -> [f64; 2]) -> bool {
    let mut c = false;
    for ring in rings {
        let n = ring.len();
        if n < 2 {
            continue;
        }
        let edges = if same(&ring[0], &ring[n - 1]) {
            n - 1
        } else {
            n
        };
        for i in 0..edges {
            let [ax, ay] = xy(&ring[i]);
            let [bx, by] = xy(&ring[(i + 1) % n]);
            if (ay > 0.0) != (by > 0.0) && 0.0 < ((bx - ax) * -ay) / (by - ay) + ax {
                c = !c;
            }
        }
    }
    c
}

fn consider(best: &mut Option<Nearest>, d2: f64, x: f64, y: f64, to: LonLat) {
    if best.as_ref().is_none_or(|b| d2 < b.d2) {
        *best = Some(Nearest { d2, x, y, to });
    }
}

fn segment(best: &mut Option<Nearest>, a: &LonLat, b: &LonLat, xy: &dyn Fn(&LonLat) -> [f64; 2]) {
    let [ax, ay] = xy(a);
    let [bx, by] = xy(b);
    let dx = bx - ax;
    let dy = by - ay;
    let l2 = dx * dx + dy * dy;
    let t = if l2 == 0.0 {
        0.0
    } else {
        -(ax * dx + ay * dy) / l2
    };
    if t <= 0.0 {
        consider(best, ax * ax + ay * ay, ax, ay, *a);
    } else if t >= 1.0 {
        consider(best, bx * bx + by * by, bx, by, *b);
    } else {
        let x = ax + t * dx;
        let y = ay + t * dy;
        let to = [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
        consider(best, x * x + y * y, x, y, to);
    }
}

/// The nearest point of a place's parts to the plane's origin, the measurement's point: a point
/// itself, the nearest point of a segment, or the origin when it is inside an area. Parts are
/// taken in order and a nearer point replaces a farther one, so of equally near points the first
/// is kept. None for parts with no position (nearestOf).
pub fn nearest_of(parts: &[Part], o: &Plane) -> Option<Nearest> {
    let mut best: Option<Nearest> = None;
    for part in parts {
        if best.as_ref().is_some_and(|b| b.d2 == 0.0) {
            break;
        }
        let (first, sequences, area): (&LonLat, &[Vec<LonLat>], bool) = match part {
            Part::Point(p) => {
                let x = wrap(p[0] - o.lon) * o.kx;
                let y = (p[1] - o.lat) * o.ky;
                consider(&mut best, x * x + y * y, x, y, *p);
                continue;
            }
            Part::Line(at) => match at.first() {
                Some(f) => (f, std::slice::from_ref(at), false),
                None => continue,
            },
            Part::Area(rings) => match rings.first().and_then(|r| r.first()) {
                Some(f) => (f, rings.as_slice(), true),
                None => continue,
            },
        };
        // The part moves as one, by the whole turns that bring its first position nearest the
        // origin.
        let lf = first[0];
        let df = wrap(lf - o.lon);
        let xy = |p: &LonLat| [(df + (p[0] - lf)) * o.kx, (p[1] - o.lat) * o.ky];
        if area && inside(sequences, &xy) {
            consider(&mut best, 0.0, 0.0, 0.0, [o.lon, o.lat]);
            continue;
        }
        for seq in sequences {
            let n = seq.len();
            if n == 0 {
                continue;
            }
            if n == 1 {
                let [x, y] = xy(&seq[0]);
                consider(&mut best, x * x + y * y, x, y, seq[0]);
                continue;
            }
            for i in 0..n - 1 {
                segment(&mut best, &seq[i], &seq[i + 1], &xy);
            }
            if area && !same(&seq[0], &seq[n - 1]) {
                segment(&mut best, &seq[n - 1], &seq[0], &xy);
            }
        }
    }
    best
}

/// Degrees clockwise from true north of a plane position seen from the origin, in [0, 360); 0,
/// never −0 (bearingOf).
pub fn bearing_of(x: f64, y: f64) -> f64 {
    let mut b = (atan2(x, y) * 180.0) / PI;
    if b < 0.0 {
        b += 360.0;
    }
    if b >= 360.0 {
        b -= 360.0;
    }
    if b == 0.0 { 0.0 } else { b }
}

/// Degrees, 0 to 180, between two directions (angleBetween).
pub fn angle_between(a: f64, b: f64) -> f64 {
    let d = (a - b).abs();
    if d > 180.0 { 360.0 - d } else { d }
}

/// A direction the wind blew from, as a row gives it: a number from 0 to 360, or None
/// (windDirection).
pub fn wind_direction(v: &Value) -> Option<f64> {
    v.as_f64()
        .filter(|x| x.is_finite() && *x >= 0.0 && *x <= 360.0)
}

/// A row of a locations dataset that places a site, an asset or a source (Place).
#[derive(Debug, Clone)]
pub struct Place {
    pub site: String,
    pub asset: Option<String>,
    pub source: Option<String>,
    /// The index of its site, asset or source among the distinct ones the places name.
    pub identity: usize,
    pub dataset_id: String,
    pub row_id: i64,
    pub parts: Vec<Part>,
    pub bbox: [f64; 4],
}

/// How far, in degrees, a longitude is from the nearest of a range's, going either way round.
fn longitude_gap(lon: f64, west: f64, east: f64) -> f64 {
    let span = east - west;
    if span >= 360.0 {
        return 0.0;
    }
    let u = (((lon - west) % 360.0) + 360.0) % 360.0;
    if u <= span {
        return 0.0;
    }
    (u - span).min(360.0 - u)
}

/// The places a measurement could be within the radius of, found by bands of latitude; a box test
/// leaves out places whose every point is farther, with a margin, so the exact distance decides
/// (PlaceIndex).
pub struct PlaceIndex {
    pub places: Vec<Place>,
    pub radius: f64,
    reach: f64,
    bands: HashMap<i64, Vec<usize>>,
    wide: Vec<usize>,
    seen: Vec<u32>,
    visit: u32,
}

impl PlaceIndex {
    pub fn new(places: Vec<Place>, radius: f64) -> PlaceIndex {
        let reach = (radius / MIN_METRES_PER_DEGREE) * (1.0 + 1e-6) + 1e-9;
        let mut bands: HashMap<i64, Vec<usize>> = HashMap::new();
        let mut wide = Vec::new();
        for (i, p) in places.iter().enumerate() {
            let lo = (p.bbox[1] / reach).floor() as i64;
            let hi = (p.bbox[3] / reach).floor() as i64;
            if hi - lo > MAX_PLACE_BANDS {
                wide.push(i);
                continue;
            }
            for b in lo..=hi {
                bands.entry(b).or_default().push(i);
            }
        }
        let seen = vec![0; places.len()];
        PlaceIndex {
            places,
            radius,
            reach,
            bands,
            wide,
            seen,
            visit: 0,
        }
    }

    /// The indices of the places that may be within the radius of the plane's origin, in
    /// ascending order.
    pub fn near(&mut self, o: &Plane) -> Vec<usize> {
        self.visit += 1;
        let mut found = Vec::new();
        let reach = self.reach;
        let limit = self.radius * (1.0 + 1e-6) + 1e-6;
        let mut take = |i: usize, seen: &mut [u32], visit: u32| {
            if seen[i] == visit {
                return;
            }
            seen[i] = visit;
            let [west, south, east, north] = self.places[i].bbox;
            if south - o.lat > reach || o.lat - north > reach {
                return;
            }
            if longitude_gap(o.lon, west, east) * o.kx > limit {
                return;
            }
            found.push(i);
        };
        let lo = ((o.lat - reach) / reach).floor() as i64;
        let hi = ((o.lat + reach) / reach).floor() as i64;
        for b in lo..=hi {
            if let Some(list) = self.bands.get(&b) {
                for &i in list {
                    take(i, &mut self.seen, self.visit);
                }
            }
        }
        for &i in &self.wide {
            take(i, &mut self.seen, self.visit);
        }
        found.sort_unstable();
        found
    }
}

/// The settings an attribution works to, as numbers.
#[derive(Debug, Clone, Copy)]
pub struct Settings {
    pub radius: f64,
    pub near: f64,
    pub wind_tolerance: f64,
}

impl Settings {
    pub fn of(v: &Value) -> Settings {
        let n = |k: &str| v[k].as_f64().unwrap_or(0.0);
        Settings {
            radius: n("radius"),
            near: n("near"),
            wind_tolerance: n("windTolerance"),
        }
    }
}

/// A candidate for a measurement, before it is listed (Candidate): its place by index.
#[derive(Debug, Clone)]
pub struct Candidate {
    pub place: usize,
    pub distance: f64,
    pub bearing: Option<f64>,
    pub off_wind: Option<f64>,
    pub wind: &'static str,
    pub counted: bool,
    pub to: LonLat,
}

/// What a measurement is attributed to: its status, the names every counted candidate shares,
/// and its candidates, the nearest first (RowAttribution).
#[derive(Debug, Clone)]
pub struct RowAttribution {
    pub status: &'static str,
    pub site: Option<String>,
    pub asset: Option<String>,
    pub source: Option<String>,
    pub candidates: Vec<Candidate>,
    pub counted: usize,
}

/// Null first, then by UTF-16 code units, as JavaScript compares strings (compareNames).
fn compare_names(a: Option<&str>, b: Option<&str>) -> std::cmp::Ordering {
    match (a, b) {
        (None, None) => std::cmp::Ordering::Equal,
        (None, Some(_)) => std::cmp::Ordering::Less,
        (Some(_), None) => std::cmp::Ordering::Greater,
        (Some(a), Some(b)) => a.encode_utf16().cmp(b.encode_utf16()),
    }
}

/// A candidate's place in the hierarchy: its site, then its asset (None for none) and source when
/// it names them (pathOf).
fn path_of(p: &Place) -> Vec<Option<&str>> {
    if p.source.is_some() {
        vec![Some(&p.site), p.asset.as_deref(), p.source.as_deref()]
    } else if p.asset.is_some() {
        vec![Some(&p.site), p.asset.as_deref()]
    } else {
        vec![Some(&p.site)]
    }
}

/// Attributes a measurement at a point, with the direction the wind blew from or None, to the
/// places within the radius, as attributeAt does: each site, asset or source once, at the nearest
/// of the rows that place it; counted near, with no wind or upwind; attributed to the deepest
/// site, asset or source every counted candidate shares, ambiguous across sites, unattributed when
/// none counts.
pub fn attribute_at(
    at: LonLat,
    wind_from: Option<f64>,
    settings: &Settings,
    index: &mut PlaceIndex,
) -> RowAttribution {
    let o = plane_at(at[0], at[1]);
    // Each identity's nearest place, in the order identities are first met.
    let mut best: Vec<(usize, f64, Nearest)> = Vec::new();
    let mut slot: HashMap<usize, usize> = HashMap::new();
    for i in index.near(&o) {
        let place = &index.places[i];
        let Some(nearest) = nearest_of(&place.parts, &o) else {
            continue;
        };
        let d = nearest.d2.sqrt();
        if d.is_nan() || d > settings.radius {
            continue;
        }
        match slot.get(&place.identity) {
            None => {
                slot.insert(place.identity, best.len());
                best.push((i, d, nearest));
            }
            Some(&k) if d < best[k].1 => best[k] = (i, d, nearest),
            Some(_) => {}
        }
    }
    let mut candidates: Vec<Candidate> = best
        .into_iter()
        .map(|(place, d, nearest)| {
            let bearing = (nearest.d2 != 0.0).then(|| bearing_of(nearest.x, nearest.y));
            let off_wind = match (bearing, wind_from) {
                (Some(b), Some(w)) => Some(angle_between(b, w)),
                _ => None,
            };
            let wind = if d <= settings.near {
                "near"
            } else if wind_from.is_none() {
                "no-wind"
            } else if off_wind.is_some_and(|a| a <= settings.wind_tolerance) {
                "upwind"
            } else {
                "not-upwind"
            };
            Candidate {
                place,
                distance: d,
                bearing,
                off_wind,
                wind,
                counted: wind != "not-upwind",
                to: nearest.to,
            }
        })
        .collect();
    let places = &index.places;
    candidates.sort_by(|p, q| {
        let (a, b) = (&places[p.place], &places[q.place]);
        p.distance
            .partial_cmp(&q.distance)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| compare_names(Some(&a.site), Some(&b.site)))
            .then_with(|| compare_names(a.asset.as_deref(), b.asset.as_deref()))
            .then_with(|| compare_names(a.source.as_deref(), b.source.as_deref()))
    });
    let mut shared: Option<Vec<Option<&str>>> = None;
    let mut counted = 0;
    for c in candidates.iter().filter(|c| c.counted) {
        counted += 1;
        let path = path_of(&places[c.place]);
        match &mut shared {
            None => shared = Some(path),
            Some(s) => {
                let k = s.iter().zip(&path).take_while(|(a, b)| a == b).count();
                s.truncate(k);
            }
        }
    }
    let owned = |v: Option<&&Option<&str>>| v.and_then(|n| n.map(String::from));
    let (status, site, asset, source) = match &shared {
        None => ("unattributed", None, None, None),
        Some(s) if s.is_empty() => ("ambiguous", None, None, None),
        Some(s) => (
            "attributed",
            owned(s.first().as_ref()),
            owned(s.get(1).as_ref()),
            owned(s.get(2).as_ref()),
        ),
    };
    RowAttribution {
        status,
        site,
        asset,
        source,
        candidates,
        counted,
    }
}

// ---------------------------------------------------------------------------------------------
// The attribute job (engine/attribution.ts)

/// The most measurement rows an attribution lists; it counts them all (MAX_ATTRIBUTED_ROWS).
pub const MAX_ATTRIBUTED_ROWS: usize = 10_000;
/// The most candidates a measurement row lists, the nearest first (MAX_ROW_CANDIDATES).
pub const MAX_ROW_CANDIDATES: usize = 10;
/// Rows of measurements read between progress reports, where a cancel gets through
/// (ATTRIBUTE_BLOCK).
pub const ATTRIBUTE_BLOCK: usize = 1024;

/// Why the project cannot be attributed before any row is read (noAttributionSettingsError).
pub fn no_settings() -> EngineError {
    EngineError::invalid(
        tx!("The project has no attribution settings."),
        tx!(
            "Set the radius, the near distance and the wind tolerance in Methane › Attribution settings, then attribute."
        ),
    )
}

fn cancelled() -> EngineError {
    EngineError::new(
        "CANCELLED",
        tx!("The attribution was cancelled."),
        tx!("Run it again when you are ready."),
    )
}

/// What an attribution read from one dataset (AttributionDataset).
struct Entry {
    dataset_id: String,
    name: String,
    kind: &'static str,
    rows: u64,
    places: u64,
    no_name: u64,
    no_position: u64,
    named: u64,
    attributed: u64,
    ambiguous: u64,
    unattributed: u64,
    invalid_wind: u64,
    problem: Value,
    problem_text: Option<Value>,
}

impl Entry {
    fn new(ds: &Dataset, kind: &'static str) -> Entry {
        Entry {
            dataset_id: ds.id.clone(),
            name: ds.name.clone(),
            kind,
            rows: ds.visible_rows(),
            places: 0,
            no_name: 0,
            no_position: 0,
            named: 0,
            attributed: 0,
            ambiguous: 0,
            unattributed: 0,
            invalid_wind: 0,
            problem: Value::Null,
            problem_text: None,
        }
    }

    /// A role whose columns no longer fit its dataset: the error's words, with its template.
    fn unusable(&mut self, e: EngineError) {
        let text = match e.message_text {
            Some(t) => *t,
            None => Text::verbatim(e.message),
        };
        self.problem = json!(text.text);
        self.problem_text = text.json();
    }

    /// Why a dataset's rows have no position, as the map says it.
    fn unplaced(&mut self, placing: &Value) {
        let u = &placing["unplaced"];
        if u.is_null() {
            return;
        }
        self.problem = u["reason"].clone();
        self.problem_text = u.get("reasonText").cloned();
    }

    fn json(&self) -> Value {
        let mut e = json!({
            "datasetId": self.dataset_id,
            "name": self.name,
            "kind": self.kind,
            "rows": self.rows,
            "places": self.places,
            "noName": self.no_name,
            "noPosition": self.no_position,
            "named": self.named,
            "attributed": self.attributed,
            "ambiguous": self.ambiguous,
            "unattributed": self.unattributed,
            "invalidWind": self.invalid_wind,
            "problem": self.problem,
        });
        if let Some(t) = &self.problem_text {
            e["problemText"] = t.clone();
        }
        e
    }
}

/// Calls `f` with each row's ID and the cells of `columns`, in row order: Null for a column that
/// is None. A cancel stops the work with the error `cancelled` gives.
fn each_row(
    engine: &Engine,
    ds: &Dataset,
    columns: &[Option<&str>],
    cancel: &AtomicBool,
    cancelled: fn() -> EngineError,
    mut f: impl FnMut(i64, &[Value]),
) -> Result<()> {
    let picked: Vec<Option<(&str, Kind)>> = columns
        .iter()
        .map(|c| {
            let c = (*c)?;
            ds.columns
                .iter()
                .find(|(id, _)| id == c)
                .map(|(_, kind)| (c, *kind))
        })
        .collect();
    let mut select = vec!["__rid".to_string()];
    select.extend(picked.iter().flatten().map(|(c, _)| quote_ident(c)));
    let sql = format!(
        "SELECT {} FROM {} ORDER BY __rid",
        select.join(", "),
        quote_ident(&ds.view)
    );
    let mut stmt = engine.conn.prepare(&sql)?;
    let mut rows = stmt.query([])?;
    let mut cells = vec![Value::Null; columns.len()];
    let mut read = 0u64;
    while let Some(row) = rows.next()? {
        read += 1;
        if read.is_multiple_of(65_536) && cancel.load(Ordering::Relaxed) {
            return Err(cancelled());
        }
        let rid: i64 = row.get(0)?;
        let mut j = 1;
        for (k, part) in picked.iter().enumerate() {
            cells[k] = match part {
                Some((_, kind)) => {
                    let v = Engine::cell(row, j, *kind)?;
                    j += 1;
                    v
                }
                None => Value::Null,
            };
        }
        f(rid, &cells);
    }
    Ok(())
}

/// A measurement row as read: whether it names a site, its wind cell and its point.
struct Measured {
    rid: i64,
    named: bool,
    wind: Value,
    at: Option<LonLat>,
}

/// What an attribution read while it held the engine (gather).
pub struct Gathered {
    settings: Value,
    places: Vec<Place>,
    identities: usize,
    entries: Vec<Entry>,
    /// Each measurements dataset's entry, by its index in `entries`, and its rows.
    measurements: Vec<(usize, Vec<Measured>)>,
}

/// A locations row as read: its ID and the site, asset and source it names.
type Named = (i64, Option<String>, Option<String>, Option<String>);

fn role_column<'a>(role: &'a Value, part: &str) -> Option<&'a str> {
    role[part].as_str()
}

/// The places the project's locations datasets give, and what each of those datasets gave
/// (PlacesRead): each entry with its index among the project's datasets.
pub struct PlacesRead {
    pub places: Vec<Place>,
    /// How many distinct sites, assets and sources they place.
    pub identities: usize,
    entries: Vec<(usize, Entry)>,
}

/// Reads the places of every dataset with a locations role, in the project's order, rows in row
/// order: the order that decides between equally near rows (readPlaces). A cancel stops the work
/// with the error `cancelled` gives.
pub fn read_places(
    engine: &Engine,
    cancel: &AtomicBool,
    cancelled: fn() -> EngineError,
) -> Result<PlacesRead> {
    let p = engine.project()?;
    let mut places: Vec<Place> = Vec::new();
    let mut identities: HashMap<(String, Option<String>, Option<String>), usize> = HashMap::new();
    let mut entries: Vec<(usize, Entry)> = Vec::new();
    for (index, ds) in p.datasets.iter().enumerate() {
        if cancel.load(Ordering::Relaxed) {
            return Err(cancelled());
        }
        let Some(role) = &ds.methane_role else {
            continue;
        };
        if role["kind"].as_str() != Some("locations") {
            continue;
        }
        let mut entry = Entry::new(ds, "locations");
        if let Some(problem) = role_columns_problem(ds, role) {
            entry.unusable(problem);
            entries.push((index, entry));
            continue;
        }
        let mut names: Vec<Named> = Vec::new();
        each_row(
            engine,
            ds,
            &[
                role_column(role, "site"),
                role_column(role, "asset"),
                role_column(role, "source"),
            ],
            cancel,
            cancelled,
            |rid, cells| {
                names.push((
                    rid,
                    name_of(&cells[0]),
                    name_of(&cells[1]),
                    name_of(&cells[2]),
                ));
            },
        )?;
        entry.no_name = names.iter().filter(|n| n.1.is_none()).count() as u64;
        let mut k = 0;
        let mut walked = 0u64;
        let q = json!({ "datasetId": ds.id, "stage": "working" });
        let (_, _, placing) = engine.walk_places(&q, &mut |rid, g| {
            walked += 1;
            if walked.is_multiple_of(65_536) && cancel.load(Ordering::Relaxed) {
                return Err(cancelled());
            }
            while k < names.len() && names[k].0 < rid {
                k += 1;
            }
            let Some((_, Some(site), asset, source)) = names.get(k).filter(|n| n.0 == rid) else {
                return Ok(());
            };
            let parts = parts_of(&g);
            let Some(bbox) = box_of_parts(&parts) else {
                return Ok(());
            };
            let key = (site.clone(), asset.clone(), source.clone());
            let next = identities.len();
            let identity = *identities.entry(key).or_insert(next);
            places.push(Place {
                site: site.clone(),
                asset: asset.clone(),
                source: source.clone(),
                identity,
                dataset_id: ds.id.clone(),
                row_id: rid,
                parts,
                bbox,
            });
            entry.places += 1;
            Ok(())
        })?;
        entry.no_position = entry.rows.saturating_sub(entry.no_name + entry.places);
        entry.unplaced(&placing);
        entries.push((index, entry));
    }
    Ok(PlacesRead {
        places,
        identities: identities.len(),
        entries,
    })
}

/// The points of a dataset's placed rows, given row by row as the rows are read in order
/// (RowPoints): a point's own position, else the centre of its box; none without a finite
/// longitude and latitude.
pub struct RowPoints {
    points: Vec<(i64, LonLat)>,
    k: usize,
    /// The map's answer for the dataset, which says why none of its rows is placed, if so.
    pub placing: Value,
}

impl RowPoints {
    pub fn read(engine: &Engine, ds: &Dataset) -> Result<RowPoints> {
        let q = json!({ "datasetId": ds.id, "stage": "working" });
        let mut points: Vec<(i64, LonLat)> = Vec::new();
        let (_, _, placing) = engine.walk_places(&q, &mut |rid, g| {
            if let Some((x, y)) =
                crate::geo::wgs84_point(&g).filter(|(x, y)| x.is_finite() && y.is_finite())
            {
                points.push((rid, [x, y]));
            }
            Ok(())
        })?;
        Ok(RowPoints {
            points,
            k: 0,
            placing,
        })
    }

    /// The point of row `rid`, or None; rows are asked for in row order, each once at most.
    pub fn at(&mut self, rid: i64) -> Option<LonLat> {
        while self.k < self.points.len() && self.points[self.k].0 < rid {
            self.k += 1;
        }
        let (r, at) = *self.points.get(self.k)?;
        if r != rid {
            return None;
        }
        self.k += 1;
        Some(at)
    }
}

/// What measurements that name no site are attributed by: the settings and the places, indexed
/// (Attributor).
pub struct Attributor {
    pub settings: Value,
    pub numbers: Settings,
    pub index: PlaceIndex,
    /// How many distinct sites, assets and sources the places are.
    pub places: usize,
}

/// The project's places, indexed for its attribution settings, or None without settings
/// (attributorOf). A cancel stops the work with the error `cancelled` gives.
pub fn attributor_of(
    engine: &Engine,
    cancel: &AtomicBool,
    cancelled: fn() -> EngineError,
) -> Result<Option<Attributor>> {
    let settings = engine.project()?.attribution.clone();
    if settings.is_null() {
        return Ok(None);
    }
    let read = read_places(engine, cancel, cancelled)?;
    let numbers = Settings::of(&settings);
    Ok(Some(Attributor {
        settings,
        numbers,
        index: PlaceIndex::new(read.places, numbers.radius),
        places: read.identities,
    }))
}

/// Reads the places of every locations dataset and the rows of every measurements dataset, in
/// project order, from their working stage (attribute, before its loop).
pub fn gather(engine: &Engine, cancel: &AtomicBool) -> Result<Gathered> {
    let p = engine.project()?;
    let settings = p.attribution.clone();
    if settings.is_null() {
        return Err(no_settings());
    }
    let read = read_places(engine, cancel, cancelled)?;
    let mut entries = read.entries;
    let mut measured: Vec<(usize, Vec<Measured>)> = Vec::new();
    for (index, ds) in p.datasets.iter().enumerate() {
        if cancel.load(Ordering::Relaxed) {
            return Err(cancelled());
        }
        let Some(role) = &ds.methane_role else {
            continue;
        };
        if role["kind"].as_str() != Some("measurements") {
            continue;
        }
        let mut entry = Entry::new(ds, "measurements");
        if let Some(problem) = role_columns_problem(ds, role) {
            entry.unusable(problem);
            entries.push((index, entry));
            continue;
        }
        let mut points = RowPoints::read(engine, ds)?;
        let mut rows: Vec<Measured> = Vec::new();
        each_row(
            engine,
            ds,
            &[role_column(role, "site"), role_column(role, "wind")],
            cancel,
            cancelled,
            |rid, cells| {
                rows.push(Measured {
                    rid,
                    named: name_of(&cells[0]).is_some(),
                    wind: cells[1].clone(),
                    at: points.at(rid),
                });
            },
        )?;
        entry.unplaced(&points.placing);
        entries.push((index, entry));
        measured.push((index, rows));
    }
    // The datasets' entries in the project's order, each measurements dataset's rows by its entry.
    entries.sort_by_key(|(index, _)| *index);
    let measurements = measured
        .into_iter()
        .filter_map(|(index, rows)| {
            entries
                .iter()
                .position(|(i, _)| *i == index)
                .map(|e| (e, rows))
        })
        .collect();
    Ok(Gathered {
        settings,
        places: read.places,
        identities: read.identities,
        entries: entries.into_iter().map(|(_, e)| e).collect(),
        measurements,
    })
}

fn number_or_null(x: Option<f64>) -> Value {
    x.map_or(Value::Null, |x| json!(x))
}

/// Attributes the rows read, without the engine: `progress` is called before each block of rows
/// with how many are done and how many there are; a cancel stops the work there. Result:
/// Attribution.
pub fn run(
    g: Gathered,
    cancel: &AtomicBool,
    progress: &mut dyn FnMut(usize, usize),
) -> Result<Value> {
    let Gathered {
        settings,
        places,
        identities,
        mut entries,
        measurements,
    } = g;
    let s = Settings::of(&settings);
    let mut index = PlaceIndex::new(places, s.radius);
    let (mut rows_named_none, mut attributed, mut ambiguous, mut unattributed, mut not_placed) =
        (0u64, 0u64, 0u64, 0u64, 0u64);
    let mut rows: Vec<Value> = Vec::new();
    let total: usize = measurements.iter().map(|(_, r)| r.len()).sum();
    let mut done = 0usize;
    for (e, measured) in &measurements {
        let entry = &mut entries[*e];
        for r in measured {
            if done.is_multiple_of(ATTRIBUTE_BLOCK) {
                if cancel.load(Ordering::Relaxed) {
                    return Err(cancelled());
                }
                progress(done, total);
            }
            done += 1;
            if r.named {
                entry.named += 1;
                continue;
            }
            rows_named_none += 1;
            let wind_from = wind_direction(&r.wind);
            if !r.wind.is_null() && wind_from.is_none() {
                entry.invalid_wind += 1;
            }
            let listed = rows.len() < MAX_ATTRIBUTED_ROWS;
            let Some(at) = r.at else {
                entry.no_position += 1;
                not_placed += 1;
                if listed {
                    rows.push(json!({
                        "datasetId": entry.dataset_id,
                        "rowId": r.rid,
                        "status": "not-placed",
                        "site": null,
                        "asset": null,
                        "source": null,
                        "windFrom": number_or_null(wind_from),
                        "at": null,
                        "candidates": [],
                        "candidateCount": 0,
                        "countedCount": 0,
                    }));
                }
                continue;
            };
            let a = attribute_at(at, wind_from, &s, &mut index);
            match a.status {
                "attributed" => {
                    entry.attributed += 1;
                    attributed += 1;
                }
                "ambiguous" => {
                    entry.ambiguous += 1;
                    ambiguous += 1;
                }
                _ => {
                    entry.unattributed += 1;
                    unattributed += 1;
                }
            }
            if !listed {
                continue;
            }
            let candidates: Vec<Value> = a
                .candidates
                .iter()
                .take(MAX_ROW_CANDIDATES)
                .map(|c| {
                    let p = &index.places[c.place];
                    json!({
                        "site": p.site,
                        "asset": p.asset,
                        "source": p.source,
                        "datasetId": p.dataset_id,
                        "rowId": p.row_id,
                        "distance": c.distance,
                        "bearing": number_or_null(c.bearing),
                        "offWind": number_or_null(c.off_wind),
                        "wind": c.wind,
                        "counted": c.counted,
                        "to": [c.to[0], c.to[1]],
                    })
                })
                .collect();
            rows.push(json!({
                "datasetId": entry.dataset_id,
                "rowId": r.rid,
                "status": a.status,
                "site": a.site,
                "asset": a.asset,
                "source": a.source,
                "windFrom": number_or_null(wind_from),
                "at": [at[0], at[1]],
                "candidates": candidates,
                "candidateCount": a.candidates.len(),
                "countedCount": a.counted,
            }));
        }
    }
    if cancel.load(Ordering::Relaxed) {
        return Err(cancelled());
    }
    progress(done, total);
    let truncated = rows_named_none > rows.len() as u64;
    Ok(json!({
        "settings": settings,
        "places": identities,
        "datasets": entries.iter().map(Entry::json).collect::<Vec<_>>(),
        "counts": {
            "rows": rows_named_none,
            "attributed": attributed,
            "ambiguous": ambiguous,
            "unattributed": unattributed,
            "notPlaced": not_placed,
        },
        "rows": rows,
        "truncated": truncated,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn geometry(text: &str) -> J {
        crate::json::parse(text).unwrap()
    }

    fn point(lon: f64, lat: f64) -> String {
        format!(r#"{{"type":"Point","coordinates":[{lon},{lat}]}}"#)
    }

    fn place(site: &str, g: &str, asset: Option<&str>, source: Option<&str>, row: i64) -> Place {
        let parts = parts_of(&geometry(g));
        let bbox = box_of_parts(&parts).unwrap();
        Place {
            site: site.into(),
            asset: asset.map(String::from),
            source: source.map(String::from),
            identity: 0,
            dataset_id: "d1".into(),
            row_id: row,
            parts,
            bbox,
        }
    }

    /// Places with their identities given as the reader gives them, by their names.
    fn index_of(mut places: Vec<Place>, radius: f64) -> PlaceIndex {
        let mut ids: HashMap<(String, Option<String>, Option<String>), usize> = HashMap::new();
        for p in &mut places {
            let next = ids.len();
            let key = (p.site.clone(), p.asset.clone(), p.source.clone());
            p.identity = *ids.entry(key).or_insert(next);
        }
        PlaceIndex::new(places, radius)
    }

    /// As toBeCloseTo: within half a unit of the last of `digits` decimal places.
    fn close(a: f64, b: f64, digits: i32) {
        assert!(
            (a - b).abs() < 0.5 * 10f64.powi(-digits),
            "{a} is not {b} to {digits} places"
        );
    }

    const SETTINGS: Settings = Settings {
        radius: 200.0,
        near: 50.0,
        wind_tolerance: 45.0,
    };
    const AT: LonLat = [-2.1, 57.1];

    fn names(a: &RowAttribution) -> (&str, Option<&str>, Option<&str>, Option<&str>) {
        (
            a.status,
            a.site.as_deref(),
            a.asset.as_deref(),
            a.source.as_deref(),
        )
    }

    #[test]
    fn the_tangent_plane_has_the_lengths_of_a_degree_of_the_ellipsoid() {
        let equator = plane_at(0.0, 0.0);
        close(equator.kx, 111319.490793, 5);
        close(equator.ky, 110574.275822, 5);
        let sixty = plane_at(10.0, 60.0);
        close(sixty.kx, 55800.001572, 5);
        close(sixty.ky, 111412.287458, 5);
    }

    #[test]
    fn parts_are_taken_in_document_order_without_positions_that_are_not_finite() {
        let g = geometry(
            r#"{"type":"GeometryCollection","geometries":[{"type":"Point","coordinates":[]},
            {"type":"MultiPoint","coordinates":[[1,2],[3],[4,5,6]]},{"type":"LineString","coordinates":[]},
            {"type":"Polygon","coordinates":[[],[[0,0],[1,0],[1,1],[0,0]]]}]}"#,
        );
        let parts = parts_of(&g);
        assert_eq!(
            parts,
            vec![
                Part::Point([1.0, 2.0]),
                Part::Point([4.0, 5.0]),
                Part::Area(vec![vec![[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 0.0]]]),
            ]
        );
        assert_eq!(box_of_parts(&parts), Some([0.0, 0.0, 4.0, 5.0]));
        assert_eq!(box_of_parts(&[]), None);
    }

    #[test]
    fn the_nearest_point_of_a_point_a_segment_and_an_area() {
        let o = plane_at(-2.1, 57.1);
        let north = nearest_of(&parts_of(&geometry(&point(-2.1, 57.101))), &o).unwrap();
        close(north.d2.sqrt(), 111.361665, 5);
        assert_eq!(bearing_of(north.x, north.y), 0.0);
        assert_eq!(north.to, [-2.1, 57.101]);
        let east = nearest_of(&parts_of(&geometry(&point(-2.099, 57.1))), &o).unwrap();
        close(east.d2.sqrt(), 60.609088, 5);
        close(bearing_of(east.x, east.y), 90.0, 12);
        let line =
            geometry(r#"{"type":"LineString","coordinates":[[-2.102,57.101],[-2.098,57.101]]}"#);
        let n = nearest_of(&parts_of(&line), &o).unwrap();
        close(n.to[0], -2.1, 12);
        close(n.to[1], 57.101, 12);
        close(n.d2.sqrt(), 111.361665, 5);
        let ring = "[[-2.11,57.09],[-2.09,57.09],[-2.09,57.11],[-2.11,57.11],[-2.11,57.09]]";
        let hole =
            "[[-2.101,57.099],[-2.099,57.099],[-2.099,57.101],[-2.101,57.101],[-2.101,57.099]]";
        let polygon = |rings: &str| {
            parts_of(&geometry(&format!(
                r#"{{"type":"Polygon","coordinates":[{rings}]}}"#
            )))
        };
        assert_eq!(
            nearest_of(&polygon(ring), &o),
            Some(Nearest {
                d2: 0.0,
                x: 0.0,
                y: 0.0,
                to: [-2.1, 57.1]
            })
        );
        // The hole's nearest edge is 0.001° of longitude away, to the east or the west.
        let holed = nearest_of(&polygon(&format!("{ring},{hole}")), &o).unwrap();
        close(holed.d2.sqrt(), 60.609088, 5);
        // A ring that is not closed is closed by its last edge.
        let open = "[[-2.11,57.09],[-2.09,57.09],[-2.09,57.11],[-2.11,57.11]]";
        assert_eq!(nearest_of(&polygon(open), &o).unwrap().d2, 0.0);
    }

    #[test]
    fn a_line_across_the_antimeridian_is_kept_whole() {
        let across = plane_at(-179.9995, 0.0);
        let line = geometry(r#"{"type":"LineString","coordinates":[[179.998,0],[179.999,0]]}"#);
        let n = nearest_of(&parts_of(&line), &across).unwrap();
        assert_eq!(n.to, [179.999, 0.0]);
        // 0.0015° of longitude at the equator, to the west.
        close(n.d2.sqrt(), 166.979236, 5);
        close(bearing_of(n.x, n.y), 270.0, 12);
        let p = nearest_of(&parts_of(&geometry(&point(179.9995, 0.0))), &across).unwrap();
        close(p.d2.sqrt(), 111.319491, 5);
        // Of equally near points the first is kept; there is none for no position.
        let two = parts_of(&geometry(
            r#"{"type":"MultiPoint","coordinates":[[0.5,0],[-0.5,0]]}"#,
        ));
        assert_eq!(
            nearest_of(&two, &plane_at(0.0, 0.0)).unwrap().to,
            [0.5, 0.0]
        );
        assert_eq!(nearest_of(&[], &across), None);
    }

    #[test]
    fn bearings_angles_and_wind_directions() {
        close(bearing_of(-1.0, -1.0), 225.0, 12);
        close(bearing_of(0.0, -1.0), 180.0, 12);
        close(bearing_of(-1.0, 0.0), 270.0, 12);
        assert_eq!(bearing_of(0.0, 1.0), 0.0);
        assert!(bearing_of(-0.0, 1.0).is_sign_positive());
        assert_eq!(bearing_of(-1e-300, 1.0), 0.0);
        assert_eq!(angle_between(350.0, 10.0), 20.0);
        assert_eq!(angle_between(90.0, 270.0), 180.0);
        assert_eq!(wind_direction(&json!(360)), Some(360.0));
        assert_eq!(wind_direction(&json!(0)), Some(0.0));
        assert_eq!(wind_direction(&json!(-1)), None);
        assert_eq!(wind_direction(&json!(361)), None);
        assert_eq!(wind_direction(&json!("270")), None);
        assert_eq!(wind_direction(&Value::Null), None);
    }

    #[test]
    fn a_measurement_is_attributed_to_what_its_counted_candidates_share() {
        let mut index = index_of(
            vec![
                place(
                    "North",
                    &point(-2.1, 57.1012),
                    Some("Compressor 1"),
                    Some("K-101 seal"),
                    0,
                ),
                place(
                    "North",
                    &point(-2.1, 57.1014),
                    Some("Compressor 1"),
                    None,
                    1,
                ),
            ],
            200.0,
        );
        let a = attribute_at(AT, None, &SETTINGS, &mut index);
        assert_eq!(
            names(&a),
            ("attributed", Some("North"), Some("Compressor 1"), None)
        );
        assert_eq!(a.counted, 2);
        let listed: Vec<_> = a
            .candidates
            .iter()
            .map(|c| (index.places[c.place].source.as_deref(), c.wind, c.counted))
            .collect();
        assert_eq!(
            listed,
            [
                (Some("K-101 seal"), "no-wind", true),
                (None, "no-wind", true)
            ]
        );
        // One source alone is named with its asset.
        let mut one = index_of(
            vec![place(
                "North",
                &point(-2.1, 57.1012),
                Some("C1"),
                Some("K-101 seal"),
                0,
            )],
            200.0,
        );
        assert_eq!(
            names(&attribute_at(AT, None, &SETTINGS, &mut one)),
            ("attributed", Some("North"), Some("C1"), Some("K-101 seal"))
        );
        // A source at the site itself has no asset; with the site's own place, only the site is shared.
        let mut site = index_of(
            vec![
                place("North", &point(-2.1, 57.1012), None, Some("Tank"), 0),
                place("North", &point(-2.1, 57.1015), None, None, 1),
            ],
            200.0,
        );
        assert_eq!(
            names(&attribute_at(AT, None, &SETTINGS, &mut site)),
            ("attributed", Some("North"), None, None)
        );
    }

    #[test]
    fn a_measurement_is_ambiguous_between_sites_and_unattributed_when_none_counts() {
        let places = vec![
            place("North", &point(-2.1, 57.1012), None, None, 0),
            place("South", &point(-2.1, 57.0985), None, None, 1),
        ];
        let mut index = index_of(places.clone(), 200.0);
        let a = attribute_at(AT, None, &SETTINGS, &mut index);
        assert_eq!((a.status, a.counted), ("ambiguous", 2));
        // The wind blew from the north: South, downwind, is ruled out; North is upwind.
        let north = attribute_at(AT, Some(0.0), &SETTINGS, &mut index);
        assert_eq!(names(&north), ("attributed", Some("North"), None, None));
        let listed: Vec<_> = north
            .candidates
            .iter()
            .map(|c| (index.places[c.place].site.as_str(), c.wind, c.off_wind))
            .collect();
        assert_eq!(
            listed,
            [
                ("North", "upwind", Some(0.0)),
                ("South", "not-upwind", Some(180.0))
            ]
        );
        assert_eq!(
            attribute_at(AT, Some(90.0), &SETTINGS, &mut index).status,
            "unattributed"
        );
        // Within the near distance a candidate counts whatever the wind.
        let near = |n: f64| Settings {
            near: n,
            ..SETTINGS
        };
        assert_eq!(
            names(&attribute_at(AT, Some(90.0), &near(150.0), &mut index)),
            ("attributed", Some("North"), None, None)
        );
        assert_eq!(
            attribute_at(AT, Some(90.0), &near(170.0), &mut index).status,
            "ambiguous"
        );
        // Nothing within the radius.
        let mut small = index_of(places, 100.0);
        let within = Settings {
            radius: 100.0,
            ..SETTINGS
        };
        let none = attribute_at(AT, None, &within, &mut small);
        assert_eq!(names(&none), ("unattributed", None, None, None));
        assert!(none.candidates.is_empty());
        assert_eq!(none.counted, 0);
    }

    #[test]
    fn each_site_asset_or_source_is_listed_once_at_its_nearest_row() {
        let mut index = index_of(
            vec![
                place("B", &point(-2.1, 57.1013), None, None, 0),
                place("A", &point(-2.1, 57.0987), None, None, 1),
                place("A", &point(-2.1, 57.1011), None, None, 2),
                place("C", &point(-2.1, 57.1011), None, None, 3),
            ],
            200.0,
        );
        let a = attribute_at(AT, None, &SETTINGS, &mut index);
        let listed: Vec<_> = a
            .candidates
            .iter()
            .map(|c| {
                (
                    index.places[c.place].site.as_str(),
                    index.places[c.place].row_id,
                )
            })
            .collect();
        assert_eq!(listed, [("A", 2), ("C", 3), ("B", 0)]);
        assert_eq!(a.candidates[0].bearing, Some(0.0));
    }

    #[test]
    fn the_index_finds_what_a_search_of_every_place_finds() {
        let mut seed: u64 = 7;
        let mut next = || {
            seed = (seed * 1103515245 + 12345) % 2147483648;
            seed as f64 / 2147483648.0
        };
        let mut places = Vec::new();
        for i in 0..400 {
            let lon = -2.1 + (next() - 0.5) * 0.02;
            let lat = 57.1 + (next() - 0.5) * 0.01;
            let g = match i % 3 {
                0 => point(lon, lat),
                1 => format!(
                    r#"{{"type":"LineString","coordinates":[[{lon},{lat}],[{},{}]]}}"#,
                    lon + 0.002,
                    lat + 0.001
                ),
                _ => format!(
                    r#"{{"type":"Polygon","coordinates":[[[{lon},{lat}],[{},{lat}],[{lon},{}],[{lon},{lat}]]]}}"#,
                    lon + 0.001,
                    lat + 0.001
                ),
            };
            places.push(place(&format!("Site {i}"), &g, None, None, i));
        }
        let radius = 300.0;
        let mut index = index_of(places.clone(), radius);
        let settings = Settings {
            radius,
            near: 0.0,
            wind_tolerance: 45.0,
        };
        for _ in 0..200 {
            let p = [-2.1 + (next() - 0.5) * 0.02, 57.1 + (next() - 0.5) * 0.01];
            let o = plane_at(p[0], p[1]);
            let mut all: Vec<&str> = places
                .iter()
                .filter(|q| nearest_of(&q.parts, &o).is_some_and(|n| n.d2.sqrt() <= radius))
                .map(|q| q.site.as_str())
                .collect();
            all.sort();
            let a = attribute_at(p, None, &settings, &mut index);
            let mut found: Vec<&str> = a
                .candidates
                .iter()
                .map(|c| index.places[c.place].site.as_str())
                .collect();
            found.sort();
            assert_eq!(found, all);
        }
    }

    #[test]
    fn settings_are_checked_in_the_order_and_words_of_the_typescript_engine() {
        let ok = json!({ "radius": 200, "near": 50, "windTolerance": 45 });
        let text = |v: Value| settings_problem(&v).map(|t| t.text);
        assert_eq!(text(ok.clone()), None);
        assert_eq!(
            text(json!({ "radius": 50000, "near": 50000, "windTolerance": 90 })),
            None
        );
        assert_eq!(
            text(json!({ "radius": 0.5, "near": 0, "windTolerance": 0.5 })),
            None
        );
        assert_eq!(
            text(json!(null)).as_deref(),
            Some("the settings are not an object")
        );
        assert_eq!(
            text(json!({ "near": 50 })).as_deref(),
            Some("the settings have no radius, windTolerance")
        );
        let mut extra = ok.clone();
        extra["z"] = json!(1);
        extra["a"] = json!(2);
        assert_eq!(
            text(extra).as_deref(),
            Some("the settings have the unknown member a, z")
        );
        let with = |k: &str, v: Value| {
            let mut s = ok.clone();
            s[k] = v;
            text(s)
        };
        let radius = "the radius is not a distance in metres greater than 0 and at most 50000";
        assert_eq!(with("radius", json!(0)).as_deref(), Some(radius));
        assert_eq!(with("radius", json!(50000.5)).as_deref(), Some(radius));
        assert_eq!(with("radius", json!("200")).as_deref(), Some(radius));
        let near = "the near distance is not a distance in metres from 0 to 50000";
        assert_eq!(with("near", json!(-1)).as_deref(), Some(near));
        assert_eq!(with("near", json!(null)).as_deref(), Some(near));
        assert_eq!(
            with("near", json!(201)).as_deref(),
            Some("the near distance is greater than the radius")
        );
        let tolerance =
            "the wind tolerance is not an angle in degrees greater than 0 and at most 90";
        assert_eq!(with("windTolerance", json!(0)).as_deref(), Some(tolerance));
        assert_eq!(with("windTolerance", json!(91)).as_deref(), Some(tolerance));
        assert_eq!(
            text(json!({ "radius": -5, "near": 10, "windTolerance": 0 })).as_deref(),
            Some(radius)
        );
        let shuffled = json!({ "windTolerance": 30, "near": 10, "radius": 100 });
        assert_eq!(
            recorded_settings(&shuffled)
                .as_object()
                .unwrap()
                .keys()
                .collect::<Vec<_>>(),
            ["radius", "near", "windTolerance"]
        );
    }
}
