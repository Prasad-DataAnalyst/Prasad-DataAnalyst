//! The GeoTIFF import, as formats/geotiff/{tiff,decode,importer}.ts read it: one image of a
//! GeoTIFF or Cloud Optimized GeoTIFF, a row per cell that holds data (SAD decision D-32).
//!
//! The image is the full resolution unless the options name an overview; by default the first
//! image within the limits is read. Each row holds the cell's row and column, the coordinates of
//! its centre when the file places its cells, then one value per band; a band equal to the
//! GDAL_NODATA value, or NaN, is empty, and a cell whose bands are all empty is not a row. A cell's
//! source locator is its row times 65,536 plus its column. Tag values are kept as doubles and the
//! coordinates computed in the same order as the TypeScript reader, so both engines give the same
//! rows, detections and messages.

use crate::detect::det;
use crate::error::{EngineError, Result};
use crate::parse::Raw;
use crate::tx;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::{Read as _, Seek, SeekFrom};
use std::path::Path;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

/// A row: its source locator and its fields.
pub type Row = (u64, Vec<Raw>);

/// A cell's source locator is its row times this, plus its column.
pub const GEOTIFF_ROW_STRIDE: u64 = 65_536;

/// Directories read at most: a longer chain is a multi-page file whose later pages are not read.
const MAX_IFDS: usize = 256;
/// Entries one directory may hold.
const MAX_ENTRIES: f64 = 4096.0;
/// Values one tag may give the reader (the offsets of at most this many strips or tiles).
const MAX_TAG_VALUES: f64 = 1_048_576.0;
/// Cells and side lengths of the images an import reads (one row per cell at most).
const GEOTIFF_MAX_CELLS: f64 = 16_777_216.0;
const GEOTIFF_MAX_SAMPLES: f64 = 67_108_864.0;
const GEOTIFF_MAX_SIDE: f64 = 65_536.0;
/// Rows in a preview sample.
const SAMPLE_ROWS: usize = 1000;
const MAX_SAFE: f64 = 9_007_199_254_740_991.0;

const NEW_SUBFILE_TYPE: u16 = 254;
const SUBFILE_TYPE: u16 = 255;
const IMAGE_WIDTH: u16 = 256;
const IMAGE_LENGTH: u16 = 257;
const BITS_PER_SAMPLE: u16 = 258;
const COMPRESSION: u16 = 259;
const PHOTOMETRIC: u16 = 262;
const FILL_ORDER: u16 = 266;
const STRIP_OFFSETS: u16 = 273;
const SAMPLES_PER_PIXEL: u16 = 277;
const ROWS_PER_STRIP: u16 = 278;
const STRIP_BYTE_COUNTS: u16 = 279;
const PLANAR_CONFIGURATION: u16 = 284;
const PREDICTOR: u16 = 317;
const TILE_WIDTH: u16 = 322;
const TILE_LENGTH: u16 = 323;
const TILE_OFFSETS: u16 = 324;
const TILE_BYTE_COUNTS: u16 = 325;
const SAMPLE_FORMAT: u16 = 339;
const YCBCR_SUBSAMPLING: u16 = 530;
const MODEL_PIXEL_SCALE: u16 = 33550;
const MODEL_TIEPOINT: u16 = 33922;
const MODEL_TRANSFORMATION: u16 = 34264;
const GEO_KEY_DIRECTORY: u16 = 34735;
const GEO_ASCII_PARAMS: u16 = 34737;
const GDAL_NODATA: u16 = 42113;

const PARSE_FIX: &str =
    "Export the raster again as a GeoTIFF from the GIS tool, then import the new copy.";
const REWRITE_FIX: &str = "Save it again with gdal_translate -co COMPRESS=DEFLATE, or from QGIS with Export › Save As and Deflate compression, then import the new file.";

/// A structure the reader cannot follow (TiffFormatError, which the importer turns into this).
fn fail(why: impl std::fmt::Display) -> EngineError {
    EngineError::new(
        "PARSE_FAILED",
        tx!("The GeoTIFF file does not parse: {}.", why),
        tx!(PARSE_FIX),
    )
}

fn cancelled() -> EngineError {
    EngineError::new(
        "CANCELLED",
        tx!("The import was cancelled."),
        tx!("Start the import again when you are ready."),
    )
}

fn re(cell: &'static OnceLock<regex::Regex>, pattern: &str) -> &'static regex::Regex {
    cell.get_or_init(|| regex::Regex::new(pattern).expect("a valid pattern"))
}

/// A number as JavaScript's String() writes it.
fn num(x: f64) -> String {
    if x.is_nan() {
        "NaN".into()
    } else if x.is_infinite() {
        if x > 0.0 { "Infinity" } else { "-Infinity" }.into()
    } else {
        crate::canonical::canonical_number(x)
    }
}

/// formatCount: commas between groups of three digits, where the TypeScript's
/// `/\B(?=(\d{3})+(?!\d))/g` puts them.
fn format_count(x: f64) -> String {
    let s: Vec<char> = num(x).chars().collect();
    let mut out = String::with_capacity(s.len() + s.len() / 3);
    for (p, &ch) in s.iter().enumerate() {
        if p > 0 && ch.is_ascii_digit() && (s[p - 1].is_ascii_alphanumeric() || s[p - 1] == '_') {
            let run = s[p..].iter().take_while(|c| c.is_ascii_digit()).count();
            if run % 3 == 0 {
                out.push(',');
            }
        }
        out.push(ch);
    }
    out
}

fn plural(n: f64, one: &str, many: &str) -> String {
    format!("{} {}", format_count(n), if n == 1.0 { one } else { many })
}

fn join(values: &[f64]) -> String {
    values
        .iter()
        .map(|v| num(*v))
        .collect::<Vec<_>>()
        .join(", ")
}

// ---------------------------------------------------------------------------------------------
// The file, read a slice at a time (tiff.ts)

struct Src {
    file: File,
    size: f64,
}

impl Src {
    fn open(path: &Path) -> Result<Src> {
        let file = File::open(path)?;
        let size = file.metadata()?.len() as f64;
        Ok(Src { file, size })
    }

    /// `length` bytes at `at`, or a parse failure when the file ends sooner.
    fn read_at(&mut self, at: f64, length: f64) -> Result<Vec<u8>> {
        let short = || fail(format!("it ends before byte {}", num(at + length)));
        if at < 0.0 || length < 0.0 || at + length > self.size {
            return Err(short());
        }
        let mut buf = vec![0u8; length as usize];
        self.file.seek(SeekFrom::Start(at as u64))?;
        self.file.read_exact(&mut buf).map_err(|_| short())?;
        Ok(buf)
    }
}

fn u16_at(b: &[u8], at: usize, le: bool) -> u16 {
    let v = [b[at], b[at + 1]];
    if le {
        u16::from_le_bytes(v)
    } else {
        u16::from_be_bytes(v)
    }
}

fn u32_at(b: &[u8], at: usize, le: bool) -> u32 {
    let v = [b[at], b[at + 1], b[at + 2], b[at + 3]];
    if le {
        u32::from_le_bytes(v)
    } else {
        u32::from_be_bytes(v)
    }
}

fn u64_at(b: &[u8], at: usize, le: bool) -> u64 {
    let mut v = [0u8; 8];
    v.copy_from_slice(&b[at..at + 8]);
    if le {
        u64::from_le_bytes(v)
    } else {
        u64::from_be_bytes(v)
    }
}

/// Unsigned whole numbers of 1, 2, 4 or 8 bytes; 8-byte values must stay below 2^53.
fn uint(b: &[u8], at: usize, size: usize, le: bool) -> Result<f64> {
    Ok(match size {
        1 => f64::from(b[at]),
        2 => f64::from(u16_at(b, at, le)),
        4 => f64::from(u32_at(b, at, le)),
        _ => {
            let v = u64_at(b, at, le);
            if v > MAX_SAFE as u64 {
                return Err(fail("an offset or count is larger than 2^53"));
            }
            v as f64
        }
    })
}

/// Bytes per value of each TIFF field type; types not listed are skipped, as libtiff does.
fn type_size(t: u16) -> Option<usize> {
    match t {
        1 | 2 | 6 | 7 => Some(1),
        3 | 8 => Some(2),
        4 | 9 | 11 | 13 => Some(4),
        5 | 10 | 12 | 16 | 17 | 18 => Some(8),
        _ => None,
    }
}

/// Field types of fractions: RATIONAL, SRATIONAL, FLOAT and DOUBLE.
fn fractional(t: u16) -> bool {
    matches!(t, 5 | 10 | 11 | 12)
}

struct Entry {
    typ: u16,
    count: f64,
    /// The values' bytes when they fit in the entry, else None and `offset` says where they are.
    inline: Option<Vec<u8>>,
    offset: f64,
}

/// One image file directory: its entries by tag, and their values read on demand.
struct Ifd {
    le: bool,
    entries: HashMap<u16, Entry>,
    next: f64,
}

impl Ifd {
    fn read(src: &mut Src, offset: f64, le: bool, big: bool) -> Result<Ifd> {
        let count_size = if big { 8 } else { 2 };
        let entry_size = if big { 20 } else { 12 };
        let value_size = if big { 8 } else { 4 };
        let head = src.read_at(offset, count_size as f64)?;
        let count = uint(&head, 0, count_size, le)?;
        if count == 0.0 {
            return Err(fail(format!(
                "the directory at byte {} has no entries",
                num(offset)
            )));
        }
        if count > MAX_ENTRIES {
            return Err(fail(format!(
                "the directory at byte {} has {} entries",
                num(offset),
                num(count)
            )));
        }
        let block = src.read_at(
            offset + count_size as f64,
            count * entry_size as f64 + value_size as f64,
        )?;
        let n = count as usize;
        let mut entries = HashMap::new();
        for i in 0..n {
            let at = i * entry_size;
            let tag = u16_at(&block, at, le);
            let typ = u16_at(&block, at + 2, le);
            let Some(size) = type_size(typ) else {
                continue;
            };
            if entries.contains_key(&tag) {
                continue;
            }
            let values = uint(&block, at + 4, value_size, le)?;
            let field = at + 4 + value_size;
            let bytes = values * size as f64;
            let entry = if bytes <= value_size as f64 {
                Entry {
                    typ,
                    count: values,
                    inline: Some(block[field..field + bytes as usize].to_vec()),
                    offset: 0.0,
                }
            } else {
                Entry {
                    typ,
                    count: values,
                    inline: None,
                    offset: uint(&block, field, value_size, le)?,
                }
            };
            entries.insert(tag, entry);
        }
        let next = uint(&block, n * entry_size, value_size, le)?;
        Ok(Ifd { le, entries, next })
    }

    fn has(&self, tag: u16) -> bool {
        self.entries.contains_key(&tag)
    }

    fn bytes(&self, src: &mut Src, e: &Entry, values: f64) -> Result<Vec<u8>> {
        let size = type_size(e.typ).unwrap_or(1) as f64;
        match &e.inline {
            Some(b) => Ok(b[..(values * size) as usize].to_vec()),
            None => src.read_at(e.offset, values * size),
        }
    }

    /// The tag's first `limit` values as numbers, or None when the file lacks it.
    fn numbers(&self, src: &mut Src, tag: u16, limit: f64) -> Result<Option<Vec<f64>>> {
        let Some(e) = self.entries.get(&tag) else {
            return Ok(None);
        };
        if e.typ == 2 {
            return Err(fail(format!("tag {tag} holds text where numbers belong")));
        }
        let n = e.count.min(limit).min(MAX_TAG_VALUES);
        let size = type_size(e.typ).unwrap_or(1);
        let b = self.bytes(src, e, n)?;
        let le = self.le;
        let mut out = Vec::with_capacity(n as usize);
        for i in 0..n as usize {
            let at = i * size;
            out.push(match e.typ {
                1 | 7 => f64::from(b[at]),
                6 => f64::from(b[at] as i8),
                3 => f64::from(u16_at(&b, at, le)),
                8 => f64::from(u16_at(&b, at, le) as i16),
                4 | 13 => f64::from(u32_at(&b, at, le)),
                9 => f64::from(u32_at(&b, at, le) as i32),
                5 => f64::from(u32_at(&b, at, le)) / f64::from(u32_at(&b, at + 4, le)),
                10 => {
                    f64::from(u32_at(&b, at, le) as i32) / f64::from(u32_at(&b, at + 4, le) as i32)
                }
                11 => f64::from(f32::from_bits(u32_at(&b, at, le))),
                12 => f64::from_bits(u64_at(&b, at, le)),
                17 => {
                    let v = u64_at(&b, at, le) as i64;
                    if v > MAX_SAFE as i64 || v < -(MAX_SAFE as i64) {
                        return Err(fail(format!("tag {tag} holds a value beyond 2^53")));
                    }
                    v as f64
                }
                _ => uint(&b, at, 8, le)?,
            });
        }
        Ok(Some(out))
    }

    /// The tag's first `limit` values, which must be whole numbers (as libtiff, which refuses a
    /// structural tag stored as a fraction), or None when the file lacks it.
    fn wholes(&self, src: &mut Src, tag: u16, limit: f64) -> Result<Option<Vec<f64>>> {
        if self.entries.get(&tag).is_some_and(|e| fractional(e.typ)) {
            return Err(fail(format!(
                "tag {tag} holds fractions where whole numbers belong"
            )));
        }
        self.numbers(src, tag, limit)
    }

    /// The tag's first value, a whole number, or `fallback` when the file lacks it.
    fn whole(&self, src: &mut Src, tag: u16, fallback: f64) -> Result<f64> {
        Ok(self
            .wholes(src, tag, 1.0)?
            .and_then(|v| v.first().copied())
            .unwrap_or(fallback))
    }

    /// The tag's text up to its first NUL, or None when the file lacks it or it is not text.
    fn text(&self, src: &mut Src, tag: u16) -> Result<Option<String>> {
        let Some(e) = self.entries.get(&tag) else {
            return Ok(None);
        };
        if e.typ != 2 {
            return Ok(None);
        }
        if e.count > MAX_TAG_VALUES {
            return Err(fail(format!("tag {tag} holds {} characters", num(e.count))));
        }
        let bytes = self.bytes(src, e, e.count)?;
        let end = bytes.iter().position(|&b| b == 0).unwrap_or(bytes.len());
        // TIFF text is 7-bit ASCII; other bytes are kept as Latin-1.
        Ok(Some(bytes[..end].iter().map(|&b| char::from(b)).collect()))
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Uint,
    Int,
    Float,
}

/// One image of the file: its size, its samples and how its cells are cut and compressed.
#[derive(Clone)]
struct Image {
    /// The image's position in TiffFile.images: 0 for the full resolution, then the overviews.
    index: usize,
    width: f64,
    height: f64,
    samples: f64,
    bits: f64,
    kind: Kind,
    compression: f64,
    predictor: f64,
    planar: f64,
    photometric: Option<f64>,
    tiled: bool,
    /// The width and height of a tile, or the image width and the rows of a strip.
    chunk_width: f64,
    chunk_height: f64,
    /// The directory's position in TiffFile.ifds.
    ifd: usize,
}

/// Where the cells are: an affine map from raster to model coordinates, or why there is none.
enum Georeferencing {
    Scale { tiepoint: [f64; 4], scale: [f64; 2] },
    Matrix([f64; 6]),
    ControlPoints(f64),
    Invalid(String),
    None,
}

struct GeoKeys {
    model: Option<f64>,
    raster: Option<f64>,
    geographic: Option<f64>,
    projected: Option<f64>,
    citation: Option<String>,
    damaged: bool,
}

struct TiffFile {
    little_endian: bool,
    ifds: Vec<Ifd>,
    /// The full-resolution image, then the overviews the reader can read, in file order.
    images: Vec<Image>,
    /// Directories that are not listed: masks, other pages, overviews of other samples.
    others: usize,
    georeferencing: Georeferencing,
    keys: Option<GeoKeys>,
    /// The GDAL_NODATA tag of the full-resolution image, as written.
    nodata: Option<String>,
}

fn header(src: &mut Src) -> Result<(bool, bool, f64)> {
    if src.size < 8.0 {
        return Err(fail("it is shorter than a TIFF header"));
    }
    let head = src.read_at(0.0, src.size.min(16.0))?;
    let order = u16_at(&head, 0, false);
    if order != 0x4949 && order != 0x4d4d {
        return Err(fail("it does not start with II or MM"));
    }
    let le = order == 0x4949;
    let magic = u16_at(&head, 2, le);
    if magic == 42 {
        return Ok((le, false, f64::from(u32_at(&head, 4, le))));
    }
    if magic != 43 {
        return Err(fail(format!("its version number is {magic}, not 42 or 43")));
    }
    if head.len() < 16 {
        return Err(fail("it is shorter than a BigTIFF header"));
    }
    let size = u16_at(&head, 4, le);
    if size != 8 || u16_at(&head, 6, le) != 0 {
        return Err(fail(format!(
            "its BigTIFF header gives an offset size of {size}, not 8"
        )));
    }
    Ok((le, true, uint(&head, 8, 8, le)?))
}

fn compression_name(c: f64) -> String {
    match c as i64 {
        2..=4 => "CCITT fax".into(),
        6 | 7 => "JPEG".into(),
        34712 => "JPEG 2000".into(),
        34887 => "LERC".into(),
        34925 => "LZMA".into(),
        50000 => "Zstandard".into(),
        50001 => "WebP".into(),
        50002 => "JPEG XL".into(),
        _ => format!("scheme {}", num(c)),
    }
}

/// Compression schemes the reader decodes: none, LZW, Deflate (both codes) and PackBits.
fn readable_compression(c: f64) -> bool {
    [1.0, 5.0, 8.0, 32946.0, 32773.0].contains(&c)
}

fn compression_label(c: f64) -> String {
    match c as i64 {
        1 => "no compression".into(),
        5 => "LZW".into(),
        8 | 32946 => "Deflate".into(),
        32773 => "PackBits".into(),
        _ => compression_name(c),
    }
}

/// The reason an image of this directory cannot be read, or the image.
fn image_of(
    src: &mut Src,
    ifd: &Ifd,
    at: usize,
    index: usize,
) -> Result<std::result::Result<Image, String>> {
    let width = ifd.whole(src, IMAGE_WIDTH, 0.0)?;
    let height = ifd.whole(src, IMAGE_LENGTH, 0.0)?;
    if width < 1.0 || height < 1.0 {
        return Ok(Err("the image has no cells".into()));
    }
    let samples = ifd.whole(src, SAMPLES_PER_PIXEL, 1.0)?;
    if samples < 1.0 {
        return Ok(Err("the image has no samples per cell".into()));
    }
    let bits_list = ifd
        .wholes(src, BITS_PER_SAMPLE, samples)?
        .unwrap_or_else(|| vec![1.0]);
    let bits = bits_list.first().copied().unwrap_or(1.0);
    if bits_list.iter().any(|b| *b != bits) {
        return Ok(Err(format!(
            "its samples have different sizes ({} bits)",
            join(&bits_list)
        )));
    }
    let formats = ifd
        .wholes(src, SAMPLE_FORMAT, samples)?
        .unwrap_or_else(|| vec![1.0]);
    let format = formats.first().copied().unwrap_or(1.0);
    if formats.iter().any(|f| *f != format) {
        return Ok(Err(format!(
            "its samples have different formats ({})",
            join(&formats)
        )));
    }
    let kind = if format == 1.0 || format == 4.0 {
        Kind::Uint
    } else if format == 2.0 {
        Kind::Int
    } else if format == 3.0 {
        Kind::Float
    } else if format == 5.0 || format == 6.0 {
        return Ok(Err("its samples are complex numbers".into()));
    } else {
        return Ok(Err(format!("its sample format is {}", num(format))));
    };
    let sizes: &[f64] = match kind {
        Kind::Float => &[32.0, 64.0],
        Kind::Int => &[8.0, 16.0, 32.0, 64.0],
        Kind::Uint => &[1.0, 2.0, 4.0, 8.0, 16.0, 32.0, 64.0],
    };
    if !sizes.contains(&bits) {
        return Ok(Err(if kind == Kind::Float && bits == 16.0 {
            "its samples are 16-bit floating-point numbers".into()
        } else {
            format!(
                "its samples are {}-bit {}",
                num(bits),
                match kind {
                    Kind::Float => "floating-point numbers",
                    Kind::Int => "signed whole numbers",
                    Kind::Uint => "whole numbers",
                }
            )
        }));
    }
    let compression = ifd.whole(src, COMPRESSION, 1.0)?;
    let predictor = ifd.whole(src, PREDICTOR, 1.0)?;
    let planar = ifd.whole(src, PLANAR_CONFIGURATION, 1.0)?;
    if planar != 1.0 && planar != 2.0 {
        return Ok(Err(format!("its planar configuration is {}", num(planar))));
    }
    let photometric = if ifd.has(PHOTOMETRIC) {
        Some(ifd.whole(src, PHOTOMETRIC, 1.0)?)
    } else {
        None
    };
    let tiled = ifd.has(TILE_WIDTH) || ifd.has(TILE_OFFSETS);
    let mut chunk_width = width;
    let chunk_height;
    if tiled {
        chunk_width = ifd.whole(src, TILE_WIDTH, 0.0)?;
        chunk_height = ifd.whole(src, TILE_LENGTH, 0.0)?;
        if chunk_width < 1.0 || chunk_height < 1.0 {
            return Ok(Err("its tiles have no size".into()));
        }
    } else {
        chunk_height = height.min(ifd.whole(src, ROWS_PER_STRIP, 4_294_967_295.0)?);
        if chunk_height < 1.0 {
            return Ok(Err("its strips have no rows".into()));
        }
    }
    Ok(Ok(Image {
        index,
        width,
        height,
        samples,
        bits,
        kind,
        compression,
        predictor,
        planar,
        photometric,
        tiled,
        chunk_width,
        chunk_height,
        ifd: at,
    }))
}

/// Why an image cannot be decoded, as the end of a sentence, or None when it can be.
fn unreadable(src: &mut Src, file: &TiffFile, image: &Image) -> Result<Option<String>> {
    if !readable_compression(image.compression) {
        return Ok(Some(format!(
            "it is compressed with {}",
            compression_name(image.compression)
        )));
    }
    let p = image.predictor;
    if p == 2.0 && (image.kind == Kind::Float || image.bits < 8.0) {
        return Ok(Some(format!(
            "it uses the horizontal predictor on {}-bit {}samples",
            num(image.bits),
            if image.kind == Kind::Float {
                "floating-point "
            } else {
                ""
            }
        )));
    }
    if p == 3.0 && image.kind != Kind::Float {
        return Ok(Some(
            "it uses the floating-point predictor on whole numbers".into(),
        ));
    }
    if p != 1.0 && p != 2.0 && p != 3.0 {
        return Ok(Some(format!("it uses predictor {}", num(p))));
    }
    let ifd = &file.ifds[image.ifd];
    if ifd.whole(src, FILL_ORDER, 1.0)? != 1.0 {
        return Ok(Some(
            "its bits are stored in reverse order (FillOrder 2)".into(),
        ));
    }
    if image.photometric == Some(6.0) {
        let sub = ifd
            .wholes(src, YCBCR_SUBSAMPLING, 2.0)?
            .unwrap_or_else(|| vec![2.0, 2.0]);
        if sub.first() != Some(&1.0) || sub.get(1) != Some(&1.0) {
            return Ok(Some("its colours are stored as subsampled YCbCr".into()));
        }
    }
    Ok(None)
}

fn georeferencing_of(src: &mut Src, ifd: &Ifd) -> Result<Georeferencing> {
    if let Some(matrix) = ifd.numbers(src, MODEL_TRANSFORMATION, 16.0)? {
        if matrix.len() < 16 {
            return Ok(Georeferencing::Invalid(
                "its model transformation has fewer than 16 values".into(),
            ));
        }
        let m = [
            matrix[0], matrix[1], matrix[3], matrix[4], matrix[5], matrix[7],
        ];
        if !m.iter().all(|v| v.is_finite()) {
            return Ok(Georeferencing::Invalid(
                "its model transformation holds a value that is not a finite number".into(),
            ));
        }
        if m[0] * m[4] - m[1] * m[3] == 0.0 {
            return Ok(Georeferencing::Invalid(
                "its model transformation maps every cell to one line".into(),
            ));
        }
        return Ok(Georeferencing::Matrix(m));
    }
    let ties = ifd.numbers(src, MODEL_TIEPOINT, MAX_TAG_VALUES)?;
    let scale = ifd.numbers(src, MODEL_PIXEL_SCALE, 3.0)?;
    let ties = match ties {
        Some(t) if t.len() >= 6 => t,
        _ => {
            return Ok(match scale {
                None => Georeferencing::None,
                Some(_) => {
                    Georeferencing::Invalid("it gives a pixel scale but no tie point".into())
                }
            });
        }
    };
    let Some(scale) = scale else {
        let count = (ties.len() / 6) as f64;
        return Ok(if count > 1.0 {
            Georeferencing::ControlPoints(count)
        } else {
            Georeferencing::Invalid("it gives a tie point but no pixel scale".into())
        });
    };
    let (i, j, x, y) = (ties[0], ties[1], ties[3], ties[4]);
    let sx = scale.first().copied().unwrap_or(0.0);
    let sy = scale.get(1).copied().unwrap_or(0.0);
    if ![i, j, x, y, sx, sy].iter().all(|v| v.is_finite()) {
        return Ok(Georeferencing::Invalid(
            "its tie point or pixel scale holds a value that is not a finite number".into(),
        ));
    }
    if sx == 0.0 || sy == 0.0 {
        return Ok(Georeferencing::Invalid("its pixel scale is zero".into()));
    }
    Ok(Georeferencing::Scale {
        tiepoint: [i, j, x, y],
        scale: [sx, sy],
    })
}

/// JavaScript's String.prototype.slice over the characters of a Latin-1 text.
fn js_slice(chars: &[char], start: f64, end: f64) -> String {
    let len = chars.len() as f64;
    let at = |x: f64| {
        if x < 0.0 {
            (len + x).max(0.0)
        } else {
            x.min(len)
        }
    };
    let (from, to) = (at(start), at(end));
    if to <= from {
        return String::new();
    }
    chars[from as usize..to as usize].iter().collect()
}

fn geo_keys_of(src: &mut Src, ifd: &Ifd) -> Result<Option<GeoKeys>> {
    let Some(dir) = ifd.wholes(src, GEO_KEY_DIRECTORY, MAX_TAG_VALUES)? else {
        return Ok(None);
    };
    let damaged = GeoKeys {
        model: None,
        raster: None,
        geographic: None,
        projected: None,
        citation: None,
        damaged: true,
    };
    let n = dir.get(3).copied().unwrap_or(0.0);
    if dir.len() < 4 || dir[0] != 1.0 || (dir.len() as f64) < 4.0 + 4.0 * n {
        return Ok(Some(damaged));
    }
    let ascii: Vec<char> = ifd
        .text(src, GEO_ASCII_PARAMS)?
        .unwrap_or_default()
        .chars()
        .collect();
    let mut shorts: HashMap<i64, f64> = HashMap::new();
    let mut texts: HashMap<i64, String> = HashMap::new();
    let mut k = 0.0;
    while k < n {
        let at = (4.0 + 4.0 * k) as usize;
        let value_at = |o: usize| dir.get(at + o).copied().unwrap_or(0.0);
        let (id, location, count, value) = (value_at(0), value_at(1), value_at(2), value_at(3));
        if location == 0.0 {
            shorts.insert(id as i64, value);
        } else if location == f64::from(GEO_ASCII_PARAMS) {
            let mut text = js_slice(&ascii, value, value + count);
            if text.ends_with('|') {
                text.pop();
            }
            texts.insert(id as i64, text);
        }
        k += 1.0;
    }
    let citation = texts
        .get(&3073)
        .or_else(|| texts.get(&2049))
        .or_else(|| texts.get(&1026))
        .map(|c| crate::units::js_trim(c).to_string())
        .filter(|c| !c.is_empty());
    Ok(Some(GeoKeys {
        model: shorts.get(&1024).copied(),
        raster: shorts.get(&1025).copied(),
        geographic: shorts.get(&2048).copied(),
        projected: shorts.get(&3072).copied(),
        citation,
        damaged: false,
    }))
}

/// Bit 0 of NewSubfileType (or SubfileType 2) marks an overview, bit 2 a transparency mask.
fn subfile(src: &mut Src, ifd: &Ifd) -> Result<(bool, bool)> {
    if ifd.has(NEW_SUBFILE_TYPE) {
        let v = ifd.whole(src, NEW_SUBFILE_TYPE, 0.0)? as i64;
        return Ok((v & 1 != 0, v & 4 != 0));
    }
    Ok((ifd.whole(src, SUBFILE_TYPE, 1.0)? == 2.0, false))
}

/// Reads the header and every directory, and lists the images the reader can read.
fn open_tiff(src: &mut Src) -> Result<TiffFile> {
    let (le, big, first) = header(src)?;
    let mut ifds: Vec<Ifd> = Vec::new();
    let mut seen: HashSet<u64> = HashSet::new();
    let mut at = first;
    while at != 0.0 && ifds.len() < MAX_IFDS {
        if !seen.insert(at as u64) {
            return Err(fail(format!(
                "its directories loop back to byte {}",
                num(at)
            )));
        }
        let ifd = Ifd::read(src, at, le, big)?;
        at = ifd.next;
        ifds.push(ifd);
    }
    if ifds.is_empty() {
        return Err(fail("it has no image directory"));
    }
    let full = match image_of(src, &ifds[0], 0, 0)? {
        Ok(image) => image,
        Err(why) => {
            return Err(fail(format!("its first image cannot be read: {why}")));
        }
    };
    let mut images = vec![full.clone()];
    let mut others = 0;
    for (k, ifd) in ifds.iter().enumerate().skip(1) {
        let (reduced, mask) = subfile(src, ifd)?;
        let image = if reduced && !mask {
            Some(image_of(src, ifd, k, images.len())?)
        } else {
            None
        };
        match image {
            Some(Ok(image))
                if image.samples == full.samples
                    && image.bits == full.bits
                    && image.kind == full.kind
                    && image.width <= full.width
                    && image.height <= full.height =>
            {
                images.push(image);
            }
            _ => others += 1,
        }
    }
    let georeferencing = georeferencing_of(src, &ifds[0])?;
    let keys = geo_keys_of(src, &ifds[0])?;
    let nodata = ifds[0].text(src, GDAL_NODATA)?;
    Ok(TiffFile {
        little_endian: le,
        ifds,
        images,
        others,
        georeferencing,
        keys,
        nodata,
    })
}

/// The strip or tile offsets and byte counts of an image, `chunks` of each.
fn chunks_of(
    src: &mut Src,
    file: &TiffFile,
    image: &Image,
    chunks: f64,
) -> Result<(Vec<f64>, Vec<f64>)> {
    let what = if image.tiled { "tile" } else { "strip" };
    let ifd = &file.ifds[image.ifd];
    let offsets = ifd.wholes(
        src,
        if image.tiled {
            TILE_OFFSETS
        } else {
            STRIP_OFFSETS
        },
        chunks,
    )?;
    let counts = ifd.wholes(
        src,
        if image.tiled {
            TILE_BYTE_COUNTS
        } else {
            STRIP_BYTE_COUNTS
        },
        chunks,
    )?;
    let Some(offsets) = offsets else {
        return Err(fail(format!(
            "its image {} lists no {what} offsets",
            image.index
        )));
    };
    let Some(counts) = counts else {
        return Err(fail(format!(
            "its image {} lists no {what} byte counts",
            image.index
        )));
    };
    if (offsets.len() as f64) < chunks || (counts.len() as f64) < chunks {
        return Err(fail(format!(
            "its image {} lists {} {what}s, not {}",
            image.index,
            offsets.len().min(counts.len()),
            num(chunks)
        )));
    }
    Ok((offsets, counts))
}

// ---------------------------------------------------------------------------------------------
// Cell data (decode.ts)

const CLEAR: usize = 256;
const EOI: usize = 257;
const FIRST: usize = 258;
const TABLE: usize = 4096;

/// TIFF LZW (TIFF 6.0 section 13): codes of 9 to 12 bits, most significant bit first, a Clear code
/// that resets the table and the width growing one code early, as libtiff writes and reads it. A
/// full table takes no more entries until the next Clear.
fn lzw_decode(input: &[u8], size: usize) -> Option<Vec<u8>> {
    let mut out = vec![0u8; size];
    let mut prefix = [0i16; TABLE];
    let mut suffix = [0u8; TABLE];
    let mut first = [0u8; TABLE];
    let mut length = [0u16; TABLE];
    for i in 0..256 {
        prefix[i] = -1;
        suffix[i] = i as u8;
        first[i] = i as u8;
        length[i] = 1;
    }
    let bits = input.len() * 8;
    let byte_at = |i: usize| u32::from(input.get(i).copied().unwrap_or(0));
    let mut next = FIRST;
    let mut width = 9usize;
    let mut prev: Option<usize> = None;
    let mut written = 0usize;
    let mut at = 0usize;
    while written < size && at + width <= bits {
        let byte = at >> 3;
        let word = (byte_at(byte) << 16) | (byte_at(byte + 1) << 8) | byte_at(byte + 2);
        let code = ((word >> (24 - (at & 7) - width)) & ((1 << width) - 1)) as usize;
        at += width;
        if code == EOI {
            break;
        }
        if code == CLEAR {
            next = FIRST;
            width = 9;
            prev = None;
            continue;
        }
        let Some(p) = prev else {
            if code > 255 {
                return None;
            }
            out[written] = code as u8;
            written += 1;
            prev = Some(code);
            continue;
        };
        if code > next || (code == next && next == TABLE) {
            return None;
        }
        if next < TABLE {
            prefix[next] = p as i16;
            suffix[next] = if code == next { first[p] } else { first[code] };
            first[next] = first[p];
            length[next] = length[p] + 1;
            next += 1;
        }
        // The code's string, written from its last byte back, cut at `size`.
        let mut k = code;
        let mut end = written + usize::from(length[code]);
        while end > size {
            k = prefix[k] as usize;
            end -= 1;
        }
        let mut q = end;
        while q > written {
            q -= 1;
            out[q] = suffix[k];
            if q > written {
                k = prefix[k] as usize;
            }
        }
        written = end;
        prev = Some(code);
        if next >= (1 << width) - 1 && width < 12 {
            width += 1;
        }
    }
    (written == size).then_some(out)
}

/// PackBits (TIFF 6.0 section 9): literal runs and repeated bytes; -128 is a no-op.
fn pack_bits_decode(input: &[u8], size: usize) -> Option<Vec<u8>> {
    let mut out = vec![0u8; size];
    let mut i = 0usize;
    let mut o = 0usize;
    while o < size && i < input.len() {
        let n = i32::from(input[i] as i8);
        i += 1;
        if n >= 0 {
            let take = ((n + 1) as usize).min(size - o);
            if i + take > input.len() {
                return None;
            }
            out[o..o + take].copy_from_slice(&input[i..i + take]);
            o += take;
            i += (n + 1) as usize;
        } else if n != -128 {
            if i >= input.len() {
                return None;
            }
            let take = ((1 - n) as usize).min(size - o);
            out[o..o + take].fill(input[i]);
            i += 1;
            o += take;
        }
    }
    (o == size).then_some(out)
}

/// The first `size` bytes of a zlib stream (inflateZlibPrefix): the header is checked, the raw
/// DEFLATE data after it decoded no further than `size` bytes, and the Adler-32 not checked.
fn inflate_zlib_prefix(compressed: &[u8], size: usize) -> Option<Vec<u8>> {
    let cmf = u32::from(compressed.first().copied().unwrap_or(0));
    let flg = u32::from(compressed.get(1).copied().unwrap_or(0));
    if compressed.len() < 2 || cmf & 0x0f != 8 || cmf >> 4 > 7 || ((cmf << 8) | flg) % 31 != 0 {
        return None;
    }
    if flg & 0x20 != 0 {
        return None;
    }
    if size == 0 {
        return Some(Vec::new());
    }
    match miniz_oxide::inflate::decompress_to_vec_with_limit(&compressed[2..], size) {
        Ok(data) => (data.len() == size).then_some(data),
        Err(e)
            if e.status == miniz_oxide::inflate::TINFLStatus::HasMoreOutput
                && e.output.len() >= size =>
        {
            let mut data = e.output;
            data.truncate(size);
            Some(data)
        }
        Err(_) => None,
    }
}

/// The first `size` bytes of a chunk's cells, or None when its data is damaged or too short.
fn decompress(compression: f64, raw: &[u8], size: usize) -> Option<Vec<u8>> {
    match compression as i64 {
        1 => (raw.len() >= size).then(|| raw[..size].to_vec()),
        5 => lzw_decode(raw, size),
        8 | 32946 => inflate_zlib_prefix(raw, size),
        32773 => pack_bits_decode(raw, size),
        _ => None,
    }
}

/// Undoes the horizontal predictor (2) in place: each sample of a row is the sum of itself and the
/// sample `stride` before it, modulo its size, in the file's byte order.
fn horizontal(buf: &mut [u8], row_bytes: usize, stride: usize, bytes: usize, le: bool) {
    let n = row_bytes / bytes;
    let mut row = 0;
    while row + row_bytes <= buf.len() {
        for k in stride..n {
            let at = row + k * bytes;
            let before = at - stride * bytes;
            match bytes {
                1 => buf[at] = buf[at].wrapping_add(buf[before]),
                2 => {
                    let v = u16_at(buf, at, le).wrapping_add(u16_at(buf, before, le));
                    let b = if le { v.to_le_bytes() } else { v.to_be_bytes() };
                    buf[at..at + 2].copy_from_slice(&b);
                }
                4 => {
                    let v = u32_at(buf, at, le).wrapping_add(u32_at(buf, before, le));
                    let b = if le { v.to_le_bytes() } else { v.to_be_bytes() };
                    buf[at..at + 4].copy_from_slice(&b);
                }
                _ => {
                    let v = u64_at(buf, at, le).wrapping_add(u64_at(buf, before, le));
                    let b = if le { v.to_le_bytes() } else { v.to_be_bytes() };
                    buf[at..at + 8].copy_from_slice(&b);
                }
            }
        }
        row += row_bytes;
    }
}

/// Undoes the floating-point predictor (3, Adobe Photoshop TIFF technical note 3) in place: the
/// bytes of a row are summed `stride` bytes apart, then unshuffled from planes of the most
/// significant byte first. The samples come out big-endian whatever the file's byte order.
fn floating_point(buf: &mut [u8], row_bytes: usize, stride: usize, bytes: usize) {
    let mut tmp = vec![0u8; row_bytes];
    let count = row_bytes / bytes;
    let mut row = 0;
    while row + row_bytes <= buf.len() {
        for i in row + stride..row + row_bytes {
            buf[i] = buf[i].wrapping_add(buf[i - stride]);
        }
        tmp.copy_from_slice(&buf[row..row + row_bytes]);
        for k in 0..count {
            for b in 0..bytes {
                buf[row + k * bytes + b] = tmp[b * count + k];
            }
        }
        row += row_bytes;
    }
}

fn undo_predictor(
    predictor: f64,
    buf: &mut [u8],
    row_bytes: usize,
    stride: usize,
    bits: f64,
    le: bool,
) {
    let bytes = (bits / 8.0) as usize;
    if predictor == 2.0 {
        horizontal(buf, row_bytes, stride, bytes, le);
    } else if predictor == 3.0 {
        floating_point(buf, row_bytes, stride, bytes);
    }
}

/// A sample as a number, or as its exact digits when a 64-bit whole number passes 2^53.
#[derive(Clone, Debug, PartialEq)]
enum Sample {
    Num(f64),
    Digits(String),
}

/// A sample of a decoded chunk: `at` is its bit offset for samples of fewer than 8 bits, else its
/// byte offset. Floating-point samples after predictor 3 are big-endian.
fn read_sample(kind: Kind, bits: u32, le: bool, data: &[u8], at: usize) -> Sample {
    if bits < 8 {
        let mask = (1u32 << bits) - 1;
        let shift = 8 - bits - (at & 7) as u32;
        return Sample::Num(f64::from((u32::from(data[at >> 3]) >> shift) & mask));
    }
    match (kind, bits) {
        (Kind::Float, 32) => Sample::Num(f64::from(f32::from_bits(u32_at(data, at, le)))),
        (Kind::Float, _) => Sample::Num(f64::from_bits(u64_at(data, at, le))),
        (Kind::Int, 8) => Sample::Num(f64::from(data[at] as i8)),
        (_, 8) => Sample::Num(f64::from(data[at])),
        (Kind::Int, 16) => Sample::Num(f64::from(u16_at(data, at, le) as i16)),
        (_, 16) => Sample::Num(f64::from(u16_at(data, at, le))),
        (Kind::Int, 32) => Sample::Num(f64::from(u32_at(data, at, le) as i32)),
        (_, 32) => Sample::Num(f64::from(u32_at(data, at, le))),
        (Kind::Int, _) => {
            let v = u64_at(data, at, le) as i64;
            if v.unsigned_abs() <= MAX_SAFE as u64 {
                Sample::Num(v as f64)
            } else {
                Sample::Digits(v.to_string())
            }
        }
        (_, _) => {
            let v = u64_at(data, at, le);
            if v <= MAX_SAFE as u64 {
                Sample::Num(v as f64)
            } else {
                Sample::Digits(v.to_string())
            }
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Limits and the image read (importer.ts)

struct Layout {
    across: f64,
    down: f64,
    planes: f64,
    /// Samples of a cell in one chunk: all of them, or one per plane.
    per_chunk: f64,
    row_bytes: f64,
    chunks: f64,
}

fn layout_of(image: &Image) -> Layout {
    let across = (image.width / image.chunk_width).ceil();
    let down = (image.height / image.chunk_height).ceil();
    let planes = if image.planar == 2.0 {
        image.samples
    } else {
        1.0
    };
    let per_chunk = if image.planar == 2.0 {
        1.0
    } else {
        image.samples
    };
    Layout {
        across,
        down,
        planes,
        per_chunk,
        row_bytes: (image.chunk_width * per_chunk * image.bits / 8.0).ceil(),
        chunks: across * down * planes,
    }
}

fn size_text(image: &Image) -> String {
    format!(
        "{} × {}",
        format_count(image.width),
        format_count(image.height)
    )
}

fn image_name(index: usize) -> String {
    if index == 0 {
        "the full-resolution image".into()
    } else {
        format!("overview {index}")
    }
}

/// Why an import does not read the image, as the end of a sentence, or None when it does.
fn over_limit(image: &Image) -> Option<String> {
    let cells = image.width * image.height;
    if cells > GEOTIFF_MAX_CELLS {
        return Some(format!(
            "it has {} cells, more than the {} an import reads",
            format_count(cells),
            format_count(GEOTIFF_MAX_CELLS)
        ));
    }
    if cells * image.samples > GEOTIFF_MAX_SAMPLES {
        return Some(format!(
            "its {} cells of {} bands hold {} values, more than the {} an import reads",
            format_count(cells),
            format_count(image.samples),
            format_count(cells * image.samples),
            format_count(GEOTIFF_MAX_SAMPLES)
        ));
    }
    if image.width > GEOTIFF_MAX_SIDE || image.height > GEOTIFF_MAX_SIDE {
        return Some(format!(
            "it is {} cells, longer than {} cells on a side",
            size_text(image),
            format_count(GEOTIFF_MAX_SIDE)
        ));
    }
    let chunks = layout_of(image).chunks;
    if chunks > MAX_TAG_VALUES {
        return Some(format!(
            "it is cut into {} {}, more than the {} an import reads",
            format_count(chunks),
            if image.tiled { "tiles" } else { "strips" },
            format_count(MAX_TAG_VALUES)
        ));
    }
    None
}

/// The image an import reads unless the options say otherwise: the first within the limits.
fn default_image(file: &TiffFile) -> Result<usize> {
    if let Some(image) = file.images.iter().find(|i| over_limit(i).is_none()) {
        return Ok(image.index);
    }
    Err(EngineError::new(
        "FORMAT_UNSUPPORTED",
        tx!(
            "The GeoTIFF is too large to import: {}, and it has no overview within the limits.",
            over_limit(&file.images[0]).unwrap_or_default()
        ),
        tx!(
            "Cut out the area you need, or add overviews, with gdal_translate -srcwin or gdaladdo, then import the new file."
        ),
    ))
}

fn chosen_image(file: &TiffFile, wanted: f64) -> Result<usize> {
    let found = (wanted >= 0.0 && wanted.fract() == 0.0 && wanted < file.images.len() as f64)
        .then(|| &file.images[wanted as usize]);
    let Some(image) = found else {
        return Err(EngineError::invalid(
            tx!(
                "The GeoTIFF has no image {}: it holds the full-resolution image and {} overviews.",
                num(wanted),
                file.images.len() - 1
            ),
            tx!("Choose one of its images in the import settings."),
        ));
    };
    if let Some(over) = over_limit(image) {
        return Err(EngineError::new(
            "FORMAT_UNSUPPORTED",
            tx!(
                "The GeoTIFF's image {} is too large to import: {}.",
                num(wanted),
                over
            ),
            tx!(
                "Choose a smaller overview in the import settings, or cut out the area you need with gdal_translate -srcwin."
            ),
        ));
    }
    Ok(image.index)
}

// ---------------------------------------------------------------------------------------------
// No data

enum NodataTest {
    Never,
    Nan,
    Value(f64),
    Digits(String),
}

struct Nodata {
    test: NodataTest,
    evidence: String,
}

impl Nodata {
    /// True when the sample is the file's no-data value.
    fn matches(&self, v: &Sample) -> bool {
        match (&self.test, v) {
            (NodataTest::Nan, Sample::Num(x)) => x.is_nan(),
            (NodataTest::Value(t), Sample::Num(x)) => x == t,
            (NodataTest::Digits(d), Sample::Digits(s)) => d == s,
            _ => false,
        }
    }
}

fn int_range(image: &Image) -> (i128, i128) {
    let bits = image.bits as u32;
    if image.kind == Kind::Int {
        (-(1i128 << (bits - 1)), (1i128 << (bits - 1)) - 1)
    } else {
        (0, (1i128 << bits) - 1)
    }
}

fn nodata_of(file: &TiffFile, image: &Image) -> Nodata {
    static NAN: OnceLock<regex::Regex> = OnceLock::new();
    static INF: OnceLock<regex::Regex> = OnceLock::new();
    static DECIMAL: OnceLock<regex::Regex> = OnceLock::new();
    static INTEGER: OnceLock<regex::Regex> = OnceLock::new();
    let float = image.kind == Kind::Float;
    let left_out = "a cell whose bands are all empty is not imported";
    let Some(text) = &file.nodata else {
        return Nodata {
            test: NodataTest::Never,
            evidence: if float {
                format!(
                    "The file names no no-data value, so only NaN makes a band empty; {left_out}."
                )
            } else {
                "The file names no no-data value, so every cell is imported.".into()
            },
        };
    };
    let t = crate::units::js_trim(text);
    let marks = format!(
        "The GDAL_NODATA tag marks {t} as no data: a band holding it is empty, and {left_out}."
    );
    let never = |why: &str| Nodata {
        test: NodataTest::Never,
        evidence: format!(
            "The GDAL_NODATA tag holds {}, {why}, so {}.",
            serde_json::to_string(t).unwrap_or_default(),
            if float {
                format!("only NaN makes a band empty; {left_out}")
            } else {
                "every cell is imported".into()
            }
        ),
    };
    if re(&NAN, r"(?i)^[+-]?nan$").is_match(t) {
        return if float {
            Nodata {
                test: NodataTest::Nan,
                evidence: marks,
            }
        } else {
            never("which no whole number can be")
        };
    }
    if re(&INF, r"(?i)^[+-]?inf(?:inity)?$").is_match(t) {
        let inf = if t.starts_with('-') {
            f64::NEG_INFINITY
        } else {
            f64::INFINITY
        };
        return if float {
            Nodata {
                test: NodataTest::Value(inf),
                evidence: marks,
            }
        } else {
            never("which no whole number can be")
        };
    }
    if !re(&DECIMAL, r"^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$").is_match(t) {
        return never("which is not a number");
    }
    let nd: f64 = t.parse().unwrap_or(f64::NAN);
    if float {
        let target = if image.bits == 32.0 {
            f64::from(nd as f32)
        } else {
            nd
        };
        return Nodata {
            test: NodataTest::Value(target),
            evidence: marks,
        };
    }
    // Whole numbers: the value must be one the samples can hold.
    let exact: Option<i128> = if re(&INTEGER, r"^[+-]?\d+$").is_match(t) {
        t.strip_prefix('+').unwrap_or(t).parse().ok()
    } else if nd.fract() == 0.0 && nd.abs() <= MAX_SAFE {
        Some(nd as i128)
    } else {
        None
    };
    let (min, max) = int_range(image);
    let Some(exact) = exact.filter(|e| *e >= min && *e <= max) else {
        return never(&format!(
            "which no {}-bit {}whole number can be",
            num(image.bits),
            if image.kind == Kind::Int {
                "signed "
            } else {
                ""
            }
        ));
    };
    // A 64-bit sample past 2^53 comes as its digits, so the value is compared as digits there.
    let safe = exact.unsigned_abs() <= MAX_SAFE as u128;
    Nodata {
        test: if safe {
            NodataTest::Value(exact as f64)
        } else {
            NodataTest::Digits(exact.to_string())
        },
        evidence: marks,
    }
}

// ---------------------------------------------------------------------------------------------
// Coordinates and the CRS

fn model_of(keys: Option<&GeoKeys>) -> Option<f64> {
    let keys = keys.filter(|k| !k.damaged)?;
    keys.model.or(if keys.projected.is_some() {
        Some(1.0)
    } else if keys.geographic.is_some() {
        Some(2.0)
    } else {
        None
    })
}

/// The names of the coordinate columns: by the GeoKeys' model type.
fn axes_of(file: &TiffFile) -> (&'static str, &'static str) {
    match model_of(file.keys.as_ref()) {
        Some(m) if m == 1.0 => ("easting", "northing"),
        Some(m) if m == 2.0 => ("longitude", "latitude"),
        _ => ("x", "y"),
    }
}

fn point_cells(file: &TiffFile) -> bool {
    file.keys.as_ref().is_some_and(|k| k.raster == Some(2.0))
}

/// Places the centre of a cell of an image in model coordinates.
struct Placer {
    matrix: Option<[f64; 6]>,
    tiepoint: [f64; 4],
    scale: [f64; 2],
    w0: f64,
    h0: f64,
    wk: f64,
    hk: f64,
    shift: f64,
}

fn settle(x: f64) -> f64 {
    if x == 0.0 { 0.0 } else { x }
}

impl Placer {
    fn place(&self, r: f64, c: f64) -> (f64, f64) {
        let i = ((c + 0.5) * self.w0) / self.wk - self.shift;
        let j = ((r + 0.5) * self.h0) / self.hk - self.shift;
        match self.matrix {
            Some([a, b, d, e, f, h]) => (settle(a * i + b * j + d), settle(e * i + f * j + h)),
            None => {
                let [ti, tj, tx0, ty0] = self.tiepoint;
                let [sx, sy] = self.scale;
                (settle(tx0 + (i - ti) * sx), settle(ty0 - (j - tj) * sy))
            }
        }
    }
}

/// The placer of a cell of `image`, or None when the file places nothing.
fn placer_of(file: &TiffFile, image: &Image) -> Option<Placer> {
    let (matrix, tiepoint, scale) = match &file.georeferencing {
        Georeferencing::Scale { tiepoint, scale } => (None, *tiepoint, *scale),
        Georeferencing::Matrix(m) => (Some(*m), [0.0; 4], [0.0; 2]),
        _ => return None,
    };
    let full = &file.images[0];
    Some(Placer {
        matrix,
        tiepoint,
        scale,
        w0: full.width,
        h0: full.height,
        wk: image.width,
        hk: image.height,
        // A PixelIsPoint file's raster coordinates name cell centres, half a cell from the corners.
        shift: if point_cells(file) { 0.5 } else { 0.0 },
    })
}

fn crs_detection(file: &TiffFile) -> Value {
    let found = |code: String, evidence: String| {
        det(
            json!({ "code": code, "source": "geotiff-keys" }),
            "high",
            "geotiff-keys",
            evidence,
            false,
        )
    };
    let unknown = |evidence: String| {
        det(
            json!({ "code": "unknown", "source": "geotiff-keys" }),
            "low",
            "geotiff-keys",
            evidence,
            false,
        )
    };
    let Some(keys) = &file.keys else {
        return unknown("The GeoTIFF places its cells but has no GeoKeys, so the coordinate reference system is not known.".into());
    };
    if keys.damaged {
        return unknown("The GeoTIFF's GeoKey directory does not parse, so the coordinate reference system is not known.".into());
    }
    let named = keys
        .citation
        .as_ref()
        .map_or(String::new(), |c| format!(" ({c})"));
    let model = model_of(Some(keys));
    if model == Some(1.0) || model == Some(2.0) {
        let (code, what) = if model == Some(1.0) {
            (keys.projected, "projected")
        } else {
            (keys.geographic, "geographic")
        };
        if let Some(code) = code.filter(|c| *c >= 1.0 && *c <= 32766.0) {
            return found(
                format!("EPSG:{}", num(code)),
                format!(
                    "The GeoKeys give the {what} coordinate reference system EPSG:{}{named}.",
                    num(code)
                ),
            );
        }
        if code == Some(32767.0) {
            return unknown(format!(
                "The GeoKeys describe a user-defined {what} system{named}, which has no EPSG code."
            ));
        }
        return unknown(format!(
            "The GeoKeys say the coordinates are {what} but give no EPSG code{named}."
        ));
    }
    if model == Some(3.0) {
        return unknown(format!(
            "The GeoKeys say the coordinates are geocentric{named}, which is not a system the import records."
        ));
    }
    unknown(format!(
        "The GeoKeys give no model type{named}, so the coordinate reference system is not known."
    ))
}

// ---------------------------------------------------------------------------------------------
// Reading cells

struct Plan {
    image: Image,
    layout: Layout,
    offsets: Vec<f64>,
    counts: Vec<f64>,
    /// The byte order of the samples: big-endian after the floating-point predictor.
    sample_le: bool,
    file_le: bool,
    nodata: Nodata,
    /// A missing strip or tile (no bytes) is all no data when the file names a value, else 0.
    missing: Option<Sample>,
    place: Option<Placer>,
}

fn plan_of(src: &mut Src, file: &TiffFile, index: usize) -> Result<Plan> {
    let image = file.images[index].clone();
    if let Some(why) = unreadable(src, file, &image)? {
        return Err(EngineError::new(
            "FORMAT_UNSUPPORTED",
            tx!("The GeoTIFF cannot be read: {}.", why),
            tx!(REWRITE_FIX),
        ));
    }
    let layout = layout_of(&image);
    let (offsets, counts) = chunks_of(src, file, &image, layout.chunks)?;
    let nodata = nodata_of(file, &image);
    Ok(Plan {
        sample_le: if image.predictor == 3.0 {
            false
        } else {
            file.little_endian
        },
        file_le: file.little_endian,
        missing: file.nodata.is_none().then_some(Sample::Num(0.0)),
        place: placer_of(file, &image),
        image,
        layout,
        offsets,
        counts,
        nodata,
    })
}

fn field_of(v: &Sample) -> Raw {
    match v {
        Sample::Digits(d) => Raw::Text(d.clone()),
        Sample::Num(x) if !x.is_finite() => Raw::Text(num(*x)),
        Sample::Num(x) => Raw::Number(settle(*x)),
    }
}

/// The decoded cells of one strip or tile, or None for a missing one.
fn chunk(src: &mut Src, plan: &Plan, index: usize, rows: f64) -> Result<Option<Vec<u8>>> {
    let image = &plan.image;
    let offset = plan.offsets[index];
    let count = plan.counts[index];
    if offset == 0.0 || count == 0.0 {
        return Ok(None);
    }
    let what = if image.tiled { "tile" } else { "strip" };
    if offset + count > src.size {
        return Err(fail(format!(
            "{what} {index} runs past the end of the file"
        )));
    }
    let raw = src.read_at(offset, count)?;
    let size = (rows * plan.layout.row_bytes) as usize;
    let Some(mut data) = decompress(image.compression, &raw, size) else {
        return Err(fail(format!(
            "{what} {index} does not decompress: its {} data is damaged or ends before its cells",
            compression_label(image.compression)
        )));
    };
    undo_predictor(
        image.predictor,
        &mut data,
        plan.layout.row_bytes as usize,
        plan.layout.per_chunk as usize,
        image.bits,
        plan.file_le,
    );
    Ok(Some(data))
}

/// The rows of one band of chunks (a strip, or a row of tiles), in row order: each cell with data
/// in at least one band.
fn chunk_row(src: &mut Src, plan: &Plan, cy: f64) -> Result<Vec<Row>> {
    let image = &plan.image;
    let layout = &plan.layout;
    let top = cy * image.chunk_height;
    let rows = image.chunk_height.min(image.height - top);
    let decoded_rows = if image.tiled {
        image.chunk_height
    } else {
        rows
    };
    let across = layout.across as usize;
    let mut views: Vec<Vec<Option<Vec<u8>>>> = Vec::new();
    for p in 0..layout.planes as usize {
        let mut plane = Vec::with_capacity(across);
        for cx in 0..across {
            let index = p as f64 * layout.across * layout.down + cy * layout.across + cx as f64;
            plane.push(chunk(src, plan, index as usize, decoded_rows)?);
        }
        views.push(plane);
    }
    let bands = image.samples as usize;
    let bits = image.bits as u32;
    let bytes = (image.bits / 8.0) as usize;
    let sub = image.bits < 8.0;
    let planar = image.planar == 2.0;
    let per_chunk = layout.per_chunk as usize;
    let row_bytes = layout.row_bytes as usize;
    let chunk_width = image.chunk_width as usize;
    let mut out = Vec::new();
    let mut values: Vec<Option<Sample>> = vec![None; bands];
    for rr in 0..rows as usize {
        let r = top as usize + rr;
        for cx in 0..across {
            let left = cx * chunk_width;
            let width = chunk_width.min(image.width as usize - left);
            for cc in 0..width {
                let mut any = false;
                for (b, value) in values.iter_mut().enumerate() {
                    let p = if planar { b } else { 0 };
                    let s = if planar { 0 } else { b };
                    let v = match &views[p][cx] {
                        None => plan.missing.clone(),
                        Some(data) => {
                            let k = cc * per_chunk + s;
                            let at = if sub {
                                rr * row_bytes * 8 + k * bits as usize
                            } else {
                                rr * row_bytes + k * bytes
                            };
                            let v = read_sample(image.kind, bits, plan.sample_le, data, at);
                            let nan = matches!(v, Sample::Num(x) if x.is_nan());
                            (!nan && !plan.nodata.matches(&v)).then_some(v)
                        }
                    };
                    if v.is_some() {
                        any = true;
                    }
                    *value = v;
                }
                if !any {
                    continue;
                }
                let c = left + cc;
                let mut fields = Vec::with_capacity(4 + bands);
                fields.push(Raw::Number(r as f64));
                fields.push(Raw::Number(c as f64));
                if let Some(place) = &plan.place {
                    let (x, y) = place.place(r as f64, c as f64);
                    fields.push(Raw::Number(x));
                    fields.push(Raw::Number(y));
                }
                for v in &values {
                    fields.push(v.as_ref().map_or(Raw::Null, field_of));
                }
                out.push((r as u64 * GEOTIFF_ROW_STRIDE + c as u64, fields));
            }
        }
    }
    Ok(out)
}

// ---------------------------------------------------------------------------------------------
// Detections

fn sample_text(image: &Image) -> String {
    let bits = format!("{}-bit", num(image.bits));
    match image.kind {
        Kind::Float => format!("{bits} floating-point numbers"),
        Kind::Int => format!("{bits} signed whole numbers"),
        Kind::Uint => format!("{bits} unsigned whole numbers"),
    }
}

fn storage_text(image: &Image) -> String {
    let cut = if image.tiled {
        format!(
            "in tiles of {} × {} cells",
            format_count(image.chunk_width),
            format_count(image.chunk_height)
        )
    } else {
        format!("in strips of {}", plural(image.chunk_height, "row", "rows"))
    };
    if image.compression == 1.0 {
        return format!("{cut}, without compression");
    }
    let predictor = if image.predictor == 2.0 {
        " and the horizontal predictor"
    } else if image.predictor == 3.0 {
        " and the floating-point predictor"
    } else {
        ""
    };
    format!(
        "{cut}, compressed with {}{predictor}",
        compression_label(image.compression)
    )
}

fn band_type(image: &Image) -> Value {
    if image.kind == Kind::Float {
        json!("number")
    } else if image.bits <= 32.0 {
        json!("integer")
    } else {
        Value::Null
    }
}

fn header_of(file: &TiffFile, image: &Image) -> Vec<String> {
    let mut header = vec!["row".to_string(), "column".to_string()];
    if placer_of(file, image).is_some() {
        let (x, y) = axes_of(file);
        header.push(x.into());
        header.push(y.into());
    }
    for b in 0..image.samples as usize {
        header.push(format!("band_{}", b + 1));
    }
    header
}

fn images_detection(file: &TiffFile) -> Value {
    let full = &file.images[0];
    let overviews = &file.images[1..];
    let mut evidence = if overviews.is_empty() {
        format!("The TIFF holds one image of {} cells.", size_text(full))
    } else {
        format!(
            "The TIFF holds an image of {} cells and {}: {}.",
            size_text(full),
            plural(overviews.len() as f64, "overview", "overviews"),
            overviews
                .iter()
                .map(size_text)
                .collect::<Vec<_>>()
                .join(", ")
        )
    };
    if file.others == 1 {
        evidence.push_str(" It also holds 1 more image (a mask, another page or an overview of other samples), which is not read.");
    } else if file.others > 1 {
        evidence.push_str(&format!(
            " It also holds {} more images (masks, other pages or overviews of other samples), which are not read.",
            format_count(file.others as f64)
        ));
    }
    det(
        json!(file.images.iter().map(size_text).collect::<Vec<_>>()),
        "high",
        "tiff-directories",
        evidence,
        false,
    )
}

fn image_detection(file: &TiffFile, image: &Image, chosen: bool) -> Value {
    let cells = format_count(image.width * image.height);
    if chosen {
        return json!({
            "value": image.index,
            "confidence": "high",
            "assumed": false,
            "source": "user",
            "method": "user-override",
            "evidence": format!(
                "Chosen in the import settings: {}, of {} cells ({cells}).",
                image_name(image.index),
                size_text(image)
            ),
        });
    }
    if image.index == 0 {
        return det(
            json!(0),
            "high",
            "cell-limit",
            format!(
                "The full-resolution image is read: {} cells ({cells}).",
                size_text(image)
            ),
            false,
        );
    }
    det(
        json!(image.index),
        "medium",
        "cell-limit",
        format!(
            "The full-resolution image is not read because {}; {}, of {} cells ({cells}), is the largest image within the limits.",
            over_limit(&file.images[0]).unwrap_or_default(),
            image_name(image.index),
            size_text(image)
        ),
        false,
    )
}

/// What each column holds (rolesDetection): the row and column identify the cell, so they are not
/// measurements; coordinates named by the GeoKeys' model type are the axes they name; bands of a
/// known type are measurements. Others (x and y, bands typed from their values) are left to
/// detection.
fn roles_detection(file: &TiffFile, image: &Image, placed: bool, typed: bool) -> Value {
    let (x, y) = axes_of(file);
    let named = placed && x != "x";
    let mut roles = vec![json!("id"), json!("id")];
    if placed {
        for axis in [x, y] {
            roles.push(if named { json!(axis) } else { Value::Null });
        }
    }
    for _ in 0..image.samples as usize {
        roles.push(if typed { json!("measure") } else { Value::Null });
    }
    let mut parts = vec!["the row and column together identify each cell".to_string()];
    if named {
        parts.push(format!("the {x} and {y} locate its centre"));
    }
    if typed {
        parts.push("the bands hold its measurements".to_string());
    }
    let last = parts.pop().unwrap_or_default();
    let text = if parts.is_empty() {
        last
    } else {
        format!("{} and {}", parts.join(", "), last)
    };
    let mut chars = text.chars();
    let sentence = match chars.next() {
        Some(first) => format!("{}{}.", first.to_uppercase(), chars.as_str()),
        None => String::new(),
    };
    det(Value::Array(roles), "high", "tiff-layout", sentence, false)
}

fn coordinates_detection(file: &TiffFile, image: &Image) -> Value {
    let by = match &file.georeferencing {
        Georeferencing::Scale { .. } => Some("A tie point and a pixel scale place"),
        Georeferencing::Matrix(_) => Some("A model transformation places"),
        _ => None,
    };
    if let Some(by) = by {
        let (x, y) = axes_of(file);
        let point = if point_cells(file) {
            " The file marks its cells as points, so its tie point names a cell centre."
        } else {
            ""
        };
        let overview = if image.index > 0 {
            " An overview's cells are placed by scaling the full-resolution image's placement."
        } else {
            ""
        };
        return det(
            json!(format!("{x}, {y}")),
            "high",
            "geotiff-georeferencing",
            format!(
                "{by} the cells; each row gives the centre of its cell as {x} and {y}.{point}{overview}"
            ),
            false,
        );
    }
    let evidence = match &file.georeferencing {
        Georeferencing::ControlPoints(count) => format!(
            "The GeoTIFF is placed by {} control points, which are not read, so the cells have no coordinates.",
            format_count(*count)
        ),
        Georeferencing::Invalid(why) => format!(
            "The GeoTIFF's placement cannot be used because {why}, so the cells have no coordinates."
        ),
        _ => "The TIFF has no georeferencing, so the cells have no coordinates; each row gives its cell's row and column.".into(),
    };
    det(
        Value::Null,
        "high",
        "geotiff-georeferencing",
        evidence,
        false,
    )
}

fn detections_of(
    file: &TiffFile,
    image: &Image,
    chosen: bool,
    nodata: &Nodata,
    rows: usize,
    complete: bool,
) -> Vec<(String, Value)> {
    let placed = placer_of(file, image).is_some();
    let band = band_type(image);
    let mut detections = vec![
        ("images".to_string(), images_detection(file)),
        ("image".to_string(), image_detection(file, image, chosen)),
        (
            "bands".to_string(),
            det(
                json!(image.samples as u64),
                "high",
                "tiff-tags",
                format!(
                    "Each cell holds {} of {}, stored {}.",
                    plural(image.samples, "band", "bands"),
                    sample_text(image),
                    storage_text(image)
                ),
                false,
            ),
        ),
        (
            "nodata".to_string(),
            det(
                file.nodata
                    .as_deref()
                    .map_or(Value::Null, |t| json!(crate::units::js_trim(t))),
                "high",
                "gdal-nodata",
                nodata.evidence.clone(),
                false,
            ),
        ),
        (
            "coordinates".to_string(),
            coordinates_detection(file, image),
        ),
    ];
    if placed {
        detections.push(("crs".to_string(), crs_detection(file)));
    }
    let mut types = vec![json!("integer"), json!("integer")];
    if placed {
        types.push(json!("number"));
        types.push(json!("number"));
    }
    for _ in 0..image.samples as usize {
        types.push(band.clone());
    }
    detections.push((
        "columnTypes".to_string(),
        det(
            Value::Array(types),
            "high",
            "tiff-tags",
            format!(
                "The file stores the row and column as whole numbers{} and the bands as {}{}.",
                if placed {
                    ", the coordinates as numbers"
                } else {
                    ""
                },
                sample_text(image),
                if band.is_null() {
                    ", whose type is read from their values"
                } else {
                    ""
                }
            ),
            false,
        ),
    ));
    detections.push((
        "columnRoles".to_string(),
        roles_detection(file, image, placed, !band.is_null()),
    ));
    if complete {
        let cells = image.width * image.height;
        detections.push((
            "rowCount".to_string(),
            det(
                json!(rows),
                "high",
                "geotiff-cells",
                format!(
                    "Of the image's {} cells, {} hold data in at least one band.",
                    format_count(cells),
                    format_count(rows as f64)
                ),
                false,
            ),
        ));
    }
    detections
}

// ---------------------------------------------------------------------------------------------
// Sniff and read

pub struct Read {
    /// The format options: the image read.
    pub options: Value,
    pub header: Vec<String>,
    pub rows: Vec<Row>,
    pub detections: Vec<(String, Value)>,
}

/// The sniff of the image `wanted` names, or of the image an import reads by default: its
/// detections and its first rows, the sample, with the row count when the sample is all of them.
pub fn sniff(path: &Path, wanted: Option<f64>) -> Result<Read> {
    let mut src = Src::open(path)?;
    let file = open_tiff(&mut src)?;
    let fallback = default_image(&file)?;
    let index = match wanted {
        None => fallback,
        Some(w) => chosen_image(&file, w)?,
    };
    let plan = plan_of(&mut src, &file, index)?;
    let mut sample: Vec<Row> = Vec::new();
    let mut rows = 0usize;
    let mut cy = 0.0;
    while cy < plan.layout.down && sample.len() < SAMPLE_ROWS {
        let found = chunk_row(&mut src, &plan, cy)?;
        rows += found.len();
        for r in found {
            if sample.len() < SAMPLE_ROWS {
                sample.push(r);
            }
        }
        cy += 1.0;
    }
    let complete = cy >= plan.layout.down;
    let image = &file.images[index];
    Ok(Read {
        options: json!({ "format": "geotiff", "geotiff": { "image": index } }),
        header: header_of(&file, image),
        detections: detections_of(
            &file,
            image,
            index != fallback,
            &plan.nodata,
            rows,
            complete,
        ),
        rows: sample,
    })
}

/// Reads every row of the image `wanted` names; returns the notes, the SHA-256 and the size.
pub fn read_rows(
    path: &Path,
    wanted: f64,
    send: &mut dyn FnMut(Row) -> Result<()>,
    cancel: &AtomicBool,
    bytes_read: &AtomicU64,
) -> Result<(Vec<crate::csv::Note>, String, u64)> {
    let mut hasher = Sha256::new();
    let mut f = File::open(path)?;
    let mut buf = vec![0u8; 1 << 20];
    let mut size = 0u64;
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        size += n as u64;
    }
    bytes_read.store(size, Ordering::Relaxed);
    let digest: String = hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    if cancel.load(Ordering::Relaxed) {
        return Err(cancelled());
    }
    let mut src = Src::open(path)?;
    let file = open_tiff(&mut src)?;
    let index = chosen_image(&file, wanted)?;
    let plan = plan_of(&mut src, &file, index)?;
    let mut cy = 0.0;
    while cy < plan.layout.down {
        if cancel.load(Ordering::Relaxed) {
            return Err(cancelled());
        }
        for row in chunk_row(&mut src, &plan, cy)? {
            send(row)?;
        }
        cy += 1.0;
    }
    Ok((Vec::new(), digest, size))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_counts_as_the_typescript_does() {
        assert_eq!(format_count(16_777_216.0), "16,777,216");
        assert_eq!(format_count(999.0), "999");
        assert_eq!(format_count(1000.0), "1,000");
        assert_eq!(
            format_count(18_446_744_073_709_552_000.0),
            "18,446,744,073,709,552,000"
        );
        assert_eq!(num(f64::NEG_INFINITY), "-Infinity");
        assert_eq!(plural(1.0, "band", "bands"), "1 band");
    }

    #[test]
    fn reads_decimals_as_number_does() {
        for (t, v) in [("1.", 1.0), (".5", 0.5), ("+2.5e1", 25.0), ("-0", -0.0)] {
            assert_eq!(t.parse::<f64>().unwrap(), v, "{t}");
        }
    }

    #[test]
    fn decodes_packbits_and_refuses_short_data() {
        assert_eq!(
            pack_bits_decode(&[0x80, 0xfe, 3, 2, 9], 3),
            Some(vec![3, 3, 3])
        );
        assert_eq!(pack_bits_decode(&[4, 1, 2], 5), None);
    }

    #[test]
    fn decodes_lzw_and_refuses_a_bad_first_code() {
        // Clear, 'A', 'B', 258 ('AB'), EOI in 9-bit codes.
        let codes = [256u32, 65, 66, 258, 257];
        let mut bits = 0u64;
        let mut n = 0;
        let mut out = Vec::new();
        for c in codes {
            bits = (bits << 9) | u64::from(c);
            n += 9;
            while n >= 8 {
                out.push((bits >> (n - 8)) as u8);
                n -= 8;
            }
        }
        if n > 0 {
            out.push((bits << (8 - n)) as u8);
        }
        assert_eq!(lzw_decode(&out, 4), Some(b"ABAB".to_vec()));
        assert_eq!(lzw_decode(&out, 3), Some(b"ABA".to_vec()));
        assert_eq!(lzw_decode(&out, 5), None);
        assert_eq!(lzw_decode(&[0x80, 0x40, 0x7f], 2), None);
    }

    #[test]
    fn inflates_a_prefix_and_no_further() {
        let data: Vec<u8> = (0..200_000u32).map(|i| ((i / 7) % 251) as u8).collect();
        let packed = miniz_oxide::deflate::compress_to_vec_zlib(&data, 6);
        assert_eq!(inflate_zlib_prefix(&packed, data.len()), Some(data.clone()));
        assert_eq!(
            inflate_zlib_prefix(&packed, 70_001).as_deref(),
            Some(&data[..70_001])
        );
        assert_eq!(inflate_zlib_prefix(&packed, data.len() + 1), None);
        assert_eq!(inflate_zlib_prefix(&[0x78, 0x9c, 0xff, 0xff], 10), None);
    }
}
