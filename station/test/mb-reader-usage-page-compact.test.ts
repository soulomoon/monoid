// The usage page (`usage`: GET /usage) and `outflowUsage` parity for a pre-quarters store whose early calls are still
// to be taken in (see mb-reader-usage-page-fixture.ts).
import { test } from "node:test";
import { pionBinary } from "../src/read/mb-reader.ts";
import { compareUsagePage } from "./mb-reader-usage-page-fixture.ts";

const skip = pionBinary() === null ? "the reader is not built here" : false;
test("the reader reads the usage page as the worker does, of a store whose calls before the quarters are taken in", { skip }, () => compareUsagePage(false));
