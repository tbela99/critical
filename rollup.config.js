import typescript from "@rollup/plugin-typescript";
import commonjs from "@rollup/plugin-commonjs";
import { dts } from "rollup-plugin-dts";
import json from "@rollup/plugin-json";
import nodeResolve from "@rollup/plugin-node-resolve";
import versionInjector from "rollup-plugin-version-injector";
import config from "./package.json" with { type: "json" };

const versionInjectoroptions = {
  injectInComments: {
    tag: `\n\t${config.description}\n\n\tAuthor(s): ${config.author}\n\tVersion: {version}\n\tLicense: ${config.license}\n`,
  },
};

const external = [
  "playwright",
  "playwright-core",
  "playwright-extra",
  "puppeteer-extra-plugin-stealth",
  "yargs",
];
const plugins = [
  typescript(),
  commonjs(),
  json(),
  nodeResolve(),
  versionInjector(versionInjectoroptions),
];
const sourcemap = true;

export default [
  {
    input: ["src/index.ts"],
    plugins,
    external: external.concat("@tbela99/rust-css-parser-napi"),
    output: [
      {
        dir: "./dist",
        preserveModules: true,
        sourcemap,
        name: "critical",
        format: "es",
      },
    ],
  },
  {
    input: "src/browser.ts",
    plugins,
    external,
    output: [
      {
        sourcemap,
        file: "./dist/browser.js",
        format: "es",
      },
      {
        sourcemap,
        file: "./dist/browser-umd.js",
        format: "iife",
        name: "critical",
      },
    ],
  },
  {
    input: "src/index.ts",
    plugins: [nodeResolve(), dts()],
    output: {
      file: "./dist/index.d.ts",
      format: "es",
    },
  },
];
