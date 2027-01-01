/** The committed fixtures of fixtures/messy (README.md describes each). */

export type FixtureName =
  | 'csv_well_daily_golden.csv'
  | 'csv_semicolon_decimalcomma_cp1252.csv'
  | 'csv_utf8_bom_crlf.csv'
  | 'tsv_utf16le_bom.tsv'
  | 'csv_title_rows_units_in_header.csv'
  | 'csv_null_markers.csv'
  | 'csv_quoted_newlines_ragged.csv'
  | 'csv_duplicates_rows_and_keys.csv'
  | 'csv_dates_ambiguous_and_mixed.csv'
  | 'csv_leading_zero_ids_ndl.csv'
  | 'csv_latlon_swapped_out_of_range.csv'
  | 'csv_timeseries_gaps_dups_flatline_spike.csv'
  | 'csv_mixed_units_in_cells.csv'
  | 'csv_pipe_delimited.csv'
  | 'csv_physical_impossible.csv'
  | 'csv_historian_pi_long.csv'
  | 'csv_historian_pi_wide.csv'
  | 'csv_scada_local_clock.csv'
  | 'csv_scada_unix_ms_opc_quality.csv'
  | 'csv_scada_unix_s_status_words.csv'
  | 'csv_run_status_on_change.csv'
  | 'csv_historian_gas_meters.csv'
  | 'csv_accounting_gas_days.csv'
  | 'csv_gas_chromatograph_hours.csv'
  | 'csv_lng_cargo_register.csv'
  | 'csv_lng_shore_register.csv'
  | 'csv_lng_noon_reports.csv'
  | 'csv_lng_emissions_register.csv'
  | 'xlsx_merged_two_row_header_units.xlsx'
  | 'xlsx_text_and_serial_dates.xlsx'
  | 'xlsx_two_tables_one_sheet.xlsx'
  | 'xlsx_date1904.xlsx'
  | 'xlsx_hidden_sheets_formulas.xlsx'
  | 'xlsx_numbers_as_text.xlsx'
  | 'xlsx_daily_reports_month.xlsx'
  | 'xls_merged_two_row_header_units.xls'
  | 'xls_date1904.xls'
  | 'geojson_wells_points_wgs84.geojson'
  | 'geojson_legacy_crs_27700.geojson'
  | 'geojson_invalid_geometries.geojson'
  | 'geojson_swapped_lonlat.geojson'
  | 'geojson_mixed_geometry_nested_props.geojson'
  | 'json_api_wrapper_nested.json'
  | 'jsonl_well_tests_crlf.jsonl'
  | 'parquet_well_daily_typed.parquet'
  | 'fgb_assets_bng_indexed.fgb'
  | 'kml_wells_folders_extended.kml'
  | 'kmz_pipelines_latin1.kmz'
  | 'shp_licence_blocks_bng.zip'
  | 'shp_wells_pointz_wgs84.zip'
  | 'gpkg_licence_blocks_bng.gpkg'
  | 'gpkg_wells_points_wgs84.gpkg'
  | 'tif_methane_plume_cog_wgs84.tif';

export const FIXTURE_NAMES: readonly FixtureName[] = Object.freeze([
  'csv_well_daily_golden.csv',
  'csv_semicolon_decimalcomma_cp1252.csv',
  'csv_utf8_bom_crlf.csv',
  'tsv_utf16le_bom.tsv',
  'csv_title_rows_units_in_header.csv',
  'csv_null_markers.csv',
  'csv_quoted_newlines_ragged.csv',
  'csv_duplicates_rows_and_keys.csv',
  'csv_dates_ambiguous_and_mixed.csv',
  'csv_leading_zero_ids_ndl.csv',
  'csv_latlon_swapped_out_of_range.csv',
  'csv_timeseries_gaps_dups_flatline_spike.csv',
  'csv_mixed_units_in_cells.csv',
  'csv_pipe_delimited.csv',
  'csv_physical_impossible.csv',
  'csv_historian_pi_long.csv',
  'csv_historian_pi_wide.csv',
  'csv_scada_local_clock.csv',
  'csv_scada_unix_ms_opc_quality.csv',
  'csv_scada_unix_s_status_words.csv',
  'csv_run_status_on_change.csv',
  'csv_historian_gas_meters.csv',
  'csv_accounting_gas_days.csv',
  'csv_gas_chromatograph_hours.csv',
  'csv_lng_cargo_register.csv',
  'csv_lng_shore_register.csv',
  'csv_lng_noon_reports.csv',
  'csv_lng_emissions_register.csv',
  'xlsx_merged_two_row_header_units.xlsx',
  'xlsx_text_and_serial_dates.xlsx',
  'xlsx_two_tables_one_sheet.xlsx',
  'xlsx_date1904.xlsx',
  'xlsx_hidden_sheets_formulas.xlsx',
  'xlsx_numbers_as_text.xlsx',
  'xlsx_daily_reports_month.xlsx',
  'xls_merged_two_row_header_units.xls',
  'xls_date1904.xls',
  'geojson_wells_points_wgs84.geojson',
  'geojson_legacy_crs_27700.geojson',
  'geojson_invalid_geometries.geojson',
  'geojson_swapped_lonlat.geojson',
  'geojson_mixed_geometry_nested_props.geojson',
  'json_api_wrapper_nested.json',
  'jsonl_well_tests_crlf.jsonl',
  'parquet_well_daily_typed.parquet',
  'fgb_assets_bng_indexed.fgb',
  'kml_wells_folders_extended.kml',
  'kmz_pipelines_latin1.kmz',
  'shp_licence_blocks_bng.zip',
  'shp_wells_pointz_wgs84.zip',
  'gpkg_licence_blocks_bng.gpkg',
  'gpkg_wells_points_wgs84.gpkg',
  'tif_methane_plume_cog_wgs84.tif',
]);
