import { expect, test } from "bun:test"
import { instructionFileClass } from "../scripts/bundle"

const constructor = (alias: string) => `return new ${alias}({
    path: displayPath,
    content: decoder.decode(file.success.bytes)
  });`
const fixture = (alias: string) => `import {
  ${alias},
  render5
} from "./skill-fixture.js";
var read = (file, displayPath) => {
  ${constructor(alias)}
};
const files = outcomes.filter((item) => item instanceof ${alias});
const found = outcomes.filter((item) => item instanceof ${alias});`

test("instruction guard follows the alias from the actual schema import and both consumers", () => {
  for (const alias of ["File", "File2", "File3", "File17"]) {
    expect(instructionFileClass(fixture(alias))).toBe(alias)
  }
})

test("instruction guard refuses stale, missing or ambiguous schema anchors", () => {
  const source = fixture("File3")
  const drift = [
    source.replace("new File3", "new File2"),
    source.replace("File3,\n", "File2,\n"),
    source.replace("File3,\n", "File3, File3,\n"),
    source.replace("instanceof File3", "instanceof File2"),
    source.replace("const found = outcomes.filter((item) => item instanceof File3);", ""),
    source.replace("decoder.decode(file.success.bytes)", "file.content"),
    source + "\n" + constructor("File3"),
    source + "\nconst extra = outcomes.filter((item) => item instanceof File3);",
  ]
  for (const candidate of drift) {
    expect(() => instructionFileClass(candidate)).toThrow("Review OpenCode instruction file schema alias")
  }
})
