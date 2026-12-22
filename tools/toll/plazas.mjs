/*
 * Which priced toll point is where. OpenStreetMap has most Illinois gantries with
 * their plaza number; the rest was matched by hand (2026-12-22) by comparing every
 * ramp of a toll road with the plaza lists the agencies publish. OSM ids are used so
 * a changed map is noticed: the build stops when one of them is gone.
 *
 * A ramp whose plaza could not be placed with certainty is in UNSURE: driving it is
 * "price unknown", never free.
 */

/** Gantries (OSM node id) whose number is missing or wrong in the map. */
export const IL_NODES = {
  6779977827: null, // Genoa Road: the entrance is free (the list has only the two exits), see IL_WAYS
  4678091831: '58', 4678106025: '58', // Winfield Road
  8758059045: '304', 8758059046: '304', 14276981786: '304', 14277285907: '304', // I-490, Franklin Avenue
};
/** By what the map calls them (the number there is missing or is another plaza's). */
export const IL_NAMES = [
  [/^Barrington Road/, '10'], [/^Interstate 57|^Illinois 83/, (p) => (p.lon > -87.8 ? '42' : null)], [/^Roselle Road/, '12'],
];
/** Ramps (OSM way id): plaza numbers that differ by direction, or have no gantry in the map. */
export const IL_WAYS = {
  394407929: '3E', 408872521: '3W',
  170775957: '6A', 170775963: '6A', 170775955: '6B', 377919478: '6B',
  986591873: '12', // "Roselle Road (EB Entrance/WB Exit)": the entrance has no gantry in the map
};
/** Illinois ramps that may or may not have a toll. */
export const IL_UNSURE = {
  'IL 23 interchange': [733786094, 733786095, 733786096, 733786097],
  'Meacham Road ramps': [898416611, 462158194, 462157662],
  'Beverly Road entrance': [983205978],
  'I-290/IL 53 entrance': [103184465],
};

/** Ohio Turnpike interchanges of the ticket section: milepost, lat, lon. Every way on or off within REACH belongs to it. */
export const OH_REACH = 1700;
export const OH = [
  [52, 41.5944, -83.8098], [59, 41.5895, -83.6648], [64, 41.5700, -83.5795], [71, 41.5250, -83.4631], [81, 41.4563, -83.2995], [91, 41.4013, -83.1049],
  [110, 41.3422, -82.7585], [118, 41.3246, -82.6180], [135, 41.3661, -82.2798], [140, 41.3766, -82.2103], [145, 41.3920, -82.1166], [152, 41.3799, -81.9834],
  [161, 41.3380, -81.8190], [173, 41.2720, -81.6310], [180, 41.2560, -81.5010], [187, 41.2533, -81.3670], [193, 41.2468, -81.2311], [209, 41.2124, -80.9545],
];
/** Barriers across the turnpike itself: milepost, lat, lon, what happens heading east, heading west. */
export const OH_MAIN = [
  [4, 41.6285, -84.7372, 'flat', 'flat'], [49, 41.6003, -83.8730, 'in', 'out'], [211, 41.1936, -80.9423, 'out', 'in'], [239, 40.9244, -80.5568, null, 'flat'],
];

/** Toll roads with no verified price, by what the map calls them. Anything not matched is still unknown, under its own name. */
export const UNPRICED = [
  [/Indiana Toll Road/, 'Indiana Toll Road'], [/Cline Avenue/, 'Cline Avenue bridge'], [/Abraham Lincoln|John F\. Kennedy Memorial|Lewis and Clark/, 'RiverLink bridge'],
  [/Pennsylvania Turnpike/, 'Pennsylvania Turnpike'], [/Wayne Six/, 'Wayne Six bridge'], [/Newell/, 'Newell bridge'], [/Memorial Bridge/, 'Memorial Bridge'], [/Cannonball/, 'St. Francisville bridge'],
];
