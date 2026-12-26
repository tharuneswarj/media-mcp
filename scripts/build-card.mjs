/** Bundle the interfaces in ui/ into self-contained pages: the card for Claude, and the library page of the cloud version. */
import { build } from "esbuild";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const read = (path) => readFile(new URL(`../ui/${path}`, import.meta.url), "utf8");
await mkdir(new URL("../dist/ui/", import.meta.url), { recursive: true });
for (const name of ["card", "library"]) {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL(`../ui/${name}.ts`, import.meta.url))],
    bundle: true, minify: true, format: "esm", target: "es2022", write: false,
  });
  const js = outputFiles[0].text.replaceAll("</script", "<\\/script");
  const css = `${await read("editor.css")}${await read(`${name}.css`)}`;
  const page = (await read(`${name}.html`)).replace("/*CSS*/", () => css).replace("/*JS*/", () => js);
  await writeFile(new URL(`../dist/ui/${name}.html`, import.meta.url), page);
}
