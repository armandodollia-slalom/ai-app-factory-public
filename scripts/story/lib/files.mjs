// The files a ticket names (`path/to/File.cs`, with or without a line): its estimate of what it touches, for the
// question round (GEN-22) and the next round of its review.
const NAMED = /`((?:[\w.-]+\/)+[\w.*-]+|[\w-]+\.[A-Za-z]{1,6})(?::\d+(?:-\d+)?)?`/g;
export const ticketFiles = (text, owns = []) => [...new Set([...owns, ...[...String(text).matchAll(NAMED)].map((m) => m[1])])];
