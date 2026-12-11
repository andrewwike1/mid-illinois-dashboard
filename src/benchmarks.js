// Industry figures from Docket's "2026 Dumpster Rental Industry Benchmark Report"
// (641,655 rentals from 1,671 haulers, June 2025 to June 2026). Mid-Illinois is in the
// Midwest region, so that's the main comparison; national figures are shown alongside.
//
// The report is Docket's proprietary data: it's for this business's own benchmarking on
// this password-protected dashboard, not for redistribution. Its pricing ranges are past
// market observations, not a price to match or coordinate on.

export const SOURCE = {
  title: 'Docket 2026 Dumpster Rental Industry Benchmark Report',
  sample: '641,655 rentals from 1,671 haulers, June 2025 to June 2026',
  region: 'Midwest',
};

// Share of rental volume by customer type (percent).
export const CUSTOMER_MIX = {
  national: { contractor: 39.5, commercial: 14.5, residential: 25.8, other: 14.7, broker: 5.5 },
  midwest: { contractor: 29.5, commercial: 17.4, residential: 40.1, other: 9.4, broker: 3.7 },
};

// Share of rentals by dumpster size (percent).
export const SIZE_MIX = {
  national: { 10: 13.6, 15: 19.8, 20: 31.9, 30: 27.8, 40: 6.9 },
  midwest: { 10: 14.1, 15: 18.5, 20: 37.9, 30: 22.5, 40: 7.0 },
};

// Price ranges per rental by size and term in days: [low, high].
export const PRICES = {
  national: {
    10: { 7: [417, 509], 10: [484, 591], 14: [459, 561] },
    15: { 7: [422, 516], 10: [478, 584], 14: [485, 593] },
    20: { 7: [502, 613], 10: [523, 640], 14: [568, 694] },
    30: { 7: [713, 871], 10: [707, 865], 14: [717, 876] },
    40: { 7: [953, 1165], 10: [828, 1012], 14: [908, 1109] },
  },
  midwest: {
    10: { 7: [342, 417], 10: [414, 506], 14: [423, 517] },
    15: { 7: [369, 452], 10: [404, 494], 14: [443, 542] },
    20: { 7: [446, 545], 10: [445, 544], 14: [509, 622] },
    30: { 7: [618, 755], 10: [725, 886], 14: [657, 803] },
    40: { 7: [770, 941], 10: [623, 761], 14: [706, 863] },
  },
};

// Average days a dumpster is out, by size.
export const RENTAL_DAYS = {
  national: { 10: 9.9, 15: 12.1, 20: 12.1, 30: 16.4, 40: 13.7 },
  midwest: { 10: 7.9, 15: 8.4, 20: 10.3, 30: 13.0, 40: 14.2 },
};

// Add-on fee revenue, $ millions, for the five fees the report tracks.
export const ADDONS = {
  national: { overweight: 139.97, fuel: 13.11, extension: 7.20, trip: 5.39, relocation: 2.25 },
  midwest: { overweight: 21.70, fuel: 3.45, extension: 2.18, trip: 2.89, relocation: 1.24 },
};

export const TASKS_PER_DRIVER_DAY = { national: 4.41, mix: { dropOff: 1.43, pickUp: 1.4, exchange: 0.88 } };
export const ONLINE_BOOKING_PCT = { national: 5.3, midwest: 10.8 };
