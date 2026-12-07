import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { classifyWorkbook } from "./pipeline.mjs";
import { loadEnv } from "./env.mjs";
import { normalizeOutputPath } from "./filename.mjs";

await loadEnv();

function parseArgs(argv) {
  const options = { input: null, output: null, previous: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--output") options.output = argv[++i];
    else if (argv[i] === "--previous") options.previous.push(argv[++i]);
    else if (!options.input) options.input = argv[i];
    else throw new Error(`알 수 없는 인자: ${argv[i]}`);
  }
  if (!options.input) throw new Error("사용법: node src/cli.mjs <원본.xlsx> [--output 결과.xlsx] [--previous 지난보고.md ...]");
  return options;
}

const options = parseArgs(process.argv.slice(2));
const inputPath = path.resolve(options.input);
const outputPath = path.resolve(normalizeOutputPath(options.output ?? path.join("outputs", `${path.basename(inputPath, ".xlsx")} (자동분류).xlsx`)));
// 지난주·지지난주 보고 목록을 여러 개 넘기면 이어 붙여 함께 적용한다.
const previousReport = (await Promise.all(options.previous.map(file => fs.readFile(path.resolve(file), "utf8")))).join("\n");
const result = await classifyWorkbook({ inputPath, outputPath, previousReport });
console.log(JSON.stringify(result, null, 2));
