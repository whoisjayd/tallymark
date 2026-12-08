/**
 * Drop trailing slashes. A loop, because the obvious regular expression backtracks
 * quadratically on a long run of slashes that is followed by something else.
 */
export function trimEndSlashes(value: string): string {
  let end = value.length
  while (value[end - 1] === '/') end--
  return value.slice(0, end)
}
