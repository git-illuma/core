const report = await Bun.file("artifacts/coverage/lcov.info").text();

function total(field: "LF" | "LH") {
  let sum = 0;
  for (const line of report.split("\n")) {
    if (line.startsWith(field + ":")) sum += Number(line.slice(3));
  }
  return sum;
}

const lines = total("LF");
const hits = total("LH");
if (!lines || !Number.isFinite(hits) || hits > lines)
  throw new Error("Invalid LCOV totals");

const coverage = (100 * hits) / lines;
const color = coverage < 80 ? "#e05d44" : coverage < 90 ? "#dfb317" : "#4c1";
const label = `${coverage.toFixed(2)}%`;
await Bun.write(
  "badges/coverage.svg",
  `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="20" role="img" aria-label="Line coverage: ${label}">
  <rect width="120" height="20" rx="3" fill="#555"/>
  <path fill="${color}" d="M65 0h52q3 0 3 3v14q0 3-3 3H65z"/>
  <g fill="white" font-family="Verdana,sans-serif" font-size="11" text-anchor="middle">
    <text x="32" y="14">Coverage</text>
    <text x="92" y="14">${label}</text>
  </g>
</svg>
`,
);
