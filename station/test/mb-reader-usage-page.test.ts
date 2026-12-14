// The usage page (`usage`: GET /usage) and the usage a Comma connect sends (`outflowUsage`), by the reader
// (stillfail-pion; read/pool.ts MOVED) as the worker reads them, on the same database: calls of
// sessions of two workspaces and the home one, in still.fail chats, Slack and Feishu threads and none, by people of the
// station's page, a Slack workspace (known and not), the cloud (named and not), of models priced by the catalog, the
// station's table, an effort tier or none, fast and not, at whole minutes and within them; every provider and access an
// account of the config can be on; tasks other stations ran here; the page's year with its chats and cards. Read for
// every viewer, in either language, over spans with partial quarters and time zones that split one at midnight, with
// and without the year's range and the tasks' own start; accounts known only as they moved away, and people of a
// connect named with the station it came from.
import { test } from "node:test";
import { pionBinary } from "../src/read/mb-reader.ts";
import { compareUsagePage } from "./mb-reader-usage-page-fixture.ts";

const skip = pionBinary() === null ? "the reader is not built here" : false;
test("the reader reads the usage page as the worker does, its contexts kept", { skip }, () => compareUsagePage(true));
