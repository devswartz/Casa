/** Links that open a route in Apple Maps or Google Maps (formats tried on a phone, docs/toll-route.md). */
export type Point = readonly [number, number];
const at = (p: Point): string => `${p[0].toFixed(5)},${p[1].toFixed(5)}`;

export function appleLink(from: Point, to: Point, via: Point[]): string {
  return `https://maps.apple.com/directions?source=${at(from)}&destination=${at(to)}${via.map((p) => `&waypoint=${at(p)}`).join('')}&mode=driving`;
}
export function googleLink(from: Point, to: Point, via: Point[]): string {
  return `https://www.google.com/maps/dir/?api=1&origin=${at(from)}&destination=${at(to)}${via.length ? `&waypoints=${via.map(at).join('%7C')}` : ''}&travelmode=driving`;
}
