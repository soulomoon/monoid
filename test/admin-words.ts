// Use the same language for the list and the pages made from it, independent of the test machine.
import { catalog } from "../web/admin-build.ts";
import { addWords, setLang, type Words } from "../web/ui/src/words.ts";

addWords({ zh: catalog("zh") as Words });
setLang({ now: () => "zh", use: () => "zh" });
