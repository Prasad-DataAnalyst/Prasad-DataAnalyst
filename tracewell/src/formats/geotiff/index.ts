// Public entry point of the formats-geotiff module, imported elsewhere as '@tw/formats-geotiff':
// the importer of GeoTIFF and Cloud Optimized GeoTIFF rasters, a row per cell that holds data,
// on a TIFF and BigTIFF reader of its own (LZW, Deflate and PackBits, both predictors).

export { geotiffImporter, sniffGeoTiff, GEOTIFF_ROW_STRIDE } from './importer';
export { GEOTIFF_MAX_CELLS, GEOTIFF_MAX_SAMPLES, GEOTIFF_MAX_SIDE } from './tiff';
