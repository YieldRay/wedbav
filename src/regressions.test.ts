import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { VFSError } from "./abstract.ts";
import { createKyselyFs } from "./fs.ts";
import { createTestDialect } from "./test-helpers.ts";

function createFs() {
  return createKyselyFs(createTestDialect(), { dbType: "sqlite" });
}

function failsWith(code: string, syscall?: string, path?: string) {
  return (err: VFSError) => {
    assert.equal(err.code, code);
    if (syscall !== undefined) assert.equal(err.syscall, syscall);
    if (path !== undefined) assert.equal(String(err.path), path);
    return true;
  };
}

describe("filesystem regressions", () => {
  describe("rename", () => {
    it("refuses an implicit destination directory without merging the trees", async () => {
      const fs = createFs();
      await fs.mkdir("/src");
      await fs.writeFile("/src/a.txt", "A");
      await fs.writeFile("/dst/keep.txt", "K");
      await assert.rejects(() => fs.rename("/src/", "/dst/"), failsWith("EEXIST", "rename", "/dst/"));
      assert.deepEqual(await fs.readdir("/dst"), ["keep.txt"]);
      assert.deepEqual(await fs.readdir("/src"), ["a.txt"]);
    });

    it("refuses a directory renamed onto a file", async () => {
      const fs = createFs();
      await fs.mkdir("/src");
      await fs.writeFile("/src/a.txt", "A");
      await fs.writeFile("/dst", "FILE");
      await assert.rejects(() => fs.rename("/src/", "/dst"), failsWith("ENOTDIR", "rename", "/dst"));
      assert.equal((await fs.stat("/dst")).isFile(), true);
      await assert.rejects(() => fs.stat("/dst/a.txt"), { code: "ENOENT" });
      assert.deepEqual((await fs.readdir("/")).sort(), ["dst", "src"]);
    });

    it("moves a directory spelled without a trailing slash", async () => {
      const fs = createFs();
      await fs.mkdir("/exp");
      await fs.writeFile("/exp/a.txt", "A");
      await fs.rename("/exp", "/exp2");
      assert.equal((await fs.stat("/exp2")).isDirectory(), true);
      assert.equal((await fs.readFile("/exp2/a.txt")).toString(), "A");
      await assert.rejects(() => fs.stat("/exp"), { code: "ENOENT" });
    });

    it("refuses a file source spelled with a trailing slash", async () => {
      const fs = createFs();
      await fs.writeFile("/f", "F");
      await assert.rejects(() => fs.rename("/f/", "/g"), failsWith("ENOTDIR", "rename", "/f/"));
      assert.equal((await fs.readFile("/f")).toString(), "F");
      await assert.rejects(() => fs.stat("/g"), { code: "ENOENT" });
    });

    it("refuses a file destination spelled with a trailing slash", async () => {
      const fs = createFs();
      await fs.writeFile("/f", "F");
      await assert.rejects(() => fs.rename("/f", "/newdir/"), failsWith("ENOTDIR", "rename", "/newdir/"));
      await assert.rejects(() => fs.stat("/newdir"), { code: "ENOENT" });
      assert.equal((await fs.readFile("/f")).toString(), "F");
    });

    it("refuses a file renamed to its own path with a trailing slash", async () => {
      const fs = createFs();
      await fs.writeFile("/f", "F");
      await assert.rejects(() => fs.rename("/f", "/f/"), failsWith("ENOTDIR", "rename", "/f/"));
      assert.equal((await fs.stat("/f")).isFile(), true);
      assert.equal((await fs.readFile("/f")).toString(), "F");
    });

    it("refuses a destination under a file", async () => {
      const fs = createFs();
      await fs.writeFile("/a", "A");
      await fs.writeFile("/b", "B");
      await assert.rejects(() => fs.rename("/b", "/a/c"), failsWith("ENOTDIR", "rename", "/a/c"));
      assert.equal((await fs.readFile("/b")).toString(), "B");
      await assert.rejects(() => fs.stat("/a/c"), { code: "ENOENT" });
      assert.deepEqual((await fs.readdir("/")).sort(), ["a", "b"]);
    });

    it("refuses a directory moved into its own subtree", async () => {
      const fs = createFs();
      await fs.writeFile("/a/b/c.txt", "C");
      await assert.rejects(() => fs.rename("/a/", "/a/b/"), failsWith("EINVAL", "rename", "/a/b/"));
      assert.equal((await fs.readFile("/a/b/c.txt")).toString(), "C");
      await assert.rejects(() => fs.stat("/a/b/b"), { code: "ENOENT" });
    });

    it("reports ENOENT for a missing source even at the same path", async () => {
      const fs = createFs();
      await assert.rejects(() => fs.rename("/missing", "/missing"), failsWith("ENOENT", "rename", "/missing"));
    });
  });

  describe("paths under a file", () => {
    it("writeFile refuses a path under a file", async () => {
      const fs = createFs();
      await fs.writeFile("/f", "F");
      await assert.rejects(() => fs.writeFile("/f/x", "X"), failsWith("ENOTDIR", "writeFile", "/f/x"));
      await assert.rejects(() => fs.stat("/f/x"), { code: "ENOENT" });
    });

    it("copyFile refuses a destination under a file", async () => {
      const fs = createFs();
      await fs.writeFile("/f", "F");
      await fs.writeFile("/src", "S");
      await assert.rejects(() => fs.copyFile("/src", "/f/y"), failsWith("ENOTDIR", "copyfile", "/f/y"));
      await assert.rejects(() => fs.stat("/f/y"), { code: "ENOENT" });
    });

    it("mkdir refuses a path under a file in both modes", async () => {
      const fs = createFs();
      await fs.writeFile("/f", "F");
      await assert.rejects(() => fs.mkdir("/f/z", { recursive: true }), failsWith("ENOTDIR", "mkdir", "/f/z"));
      await assert.rejects(() => fs.mkdir("/f/z"), failsWith("ENOTDIR", "mkdir", "/f/z"));
      await assert.rejects(() => fs.stat("/f/z"), { code: "ENOENT" });
    });
  });

  describe("copyFile directory source", () => {
    it("refuses a directory source and keeps the EINVAL form", async () => {
      const fs = createFs();
      await fs.mkdir("/dir");
      await assert.rejects(() => fs.copyFile("/dir", "/out"), failsWith("EISDIR", "copyfile", "/dir"));
      await assert.rejects(() => fs.copyFile("/dir/", "/out"), failsWith("EINVAL", "copyfile", "/out"));
      await assert.rejects(() => fs.stat("/out"), { code: "ENOENT" });
    });

    it("refuses an implicit directory source", async () => {
      const fs = createFs();
      await fs.writeFile("/dir/f.txt", "x");
      await assert.rejects(() => fs.copyFile("/dir", "/out"), failsWith("EISDIR", "copyfile", "/dir"));
    });

    it("checks the source before destination errors", async () => {
      const fs = createFs();
      await fs.writeFile("/file", "F");
      await fs.writeFile("/src", "S");
      await fs.mkdir("/dir");
      await assert.rejects(() => fs.copyFile("/missing", "/file/child"), failsWith("ENOENT", "copyfile", "/missing"));
      await assert.rejects(() => fs.copyFile("/dir", "/file/child"), failsWith("EISDIR", "copyfile", "/dir"));
      await assert.rejects(() => fs.copyFile("/missing", "/dir"), failsWith("ENOENT", "copyfile", "/missing"));
      await assert.rejects(() => fs.copyFile("/src", "/file/child"), failsWith("ENOTDIR", "copyfile", "/file/child"));
    });
  });

  describe("readFile directory and trailing-slash paths", () => {
    it("refuses a file path with a trailing slash", async () => {
      const fs = createFs();
      await fs.writeFile("/f", "F");
      await assert.rejects(() => fs.readFile("/f/"), failsWith("ENOTDIR", "readFile", "/f/"));
      assert.equal((await fs.readFile("/f")).toString(), "F");
      assert.equal(await fs.readFile("/f", { encoding: "utf8" }), "F");
    });

    it("refuses a directory in either spelling", async () => {
      const fs = createFs();
      await fs.mkdir("/dir");
      await assert.rejects(() => fs.readFile("/dir"), failsWith("EISDIR", "readFile", "/dir"));
      await assert.rejects(() => fs.readFile("/dir/"), failsWith("EISDIR", "readFile", "/dir/"));
    });

    it("refuses a missing path in either spelling", async () => {
      const fs = createFs();
      await assert.rejects(() => fs.readFile("/missing"), failsWith("ENOENT", "readFile", "/missing"));
      await assert.rejects(() => fs.readFile("/missing/"), failsWith("ENOENT", "readFile", "/missing/"));
    });
  });

  describe("readdir dirents", () => {
    it("reports the full parent path for direct and recursive entries", async () => {
      const fs = createFs();
      await fs.writeFile("/one/two/three/deep.txt", "x");
      await fs.writeFile("/one/top.txt", "y");

      const direct = await fs.readdir("/one", { withFileTypes: true });
      const two = direct.find((entry) => entry.name === "two");
      assert.ok(two);
      assert.equal(two.parentPath, "/one");
      assert.equal(two.isDirectory(), true);
      const top = direct.find((entry) => entry.name === "top.txt");
      assert.ok(top);
      assert.equal(top.parentPath, "/one");
      assert.equal(top.isDirectory(), false);

      const recursive = await fs.readdir("/one", { withFileTypes: true, recursive: true });
      const deep = recursive.find((entry) => entry.name === "deep.txt");
      assert.ok(deep);
      assert.equal(deep.parentPath, "/one/two/three");
      assert.equal(deep.isDirectory(), false);
      const three = recursive.find((entry) => entry.name === "three");
      assert.ok(three);
      assert.equal(three.parentPath, "/one/two");
    });
  });

  describe("mkdir return value", () => {
    it("returns the first directory it created", async () => {
      const fs = createFs();
      assert.equal(await fs.mkdir("/x/y/z", { recursive: true }), "/x");
      assert.equal(await fs.mkdir("/x/y/w", { recursive: true }), "/x/y/w");
      const partial = createFs();
      await partial.mkdir("/p");
      assert.equal(await partial.mkdir("/p/q/r", { recursive: true }), "/p/q");
      assert.equal(await fs.mkdir("/x/y/z", { recursive: true }), undefined);
      assert.equal(await fs.mkdir("/plain"), undefined);
    });
  });

  describe("implicit parent directories", () => {
    it("writes through missing parents", async () => {
      const fs = createFs();
      await fs.writeFile("/a/b/c.txt", "C");
      assert.equal((await fs.stat("/a")).isDirectory(), true);
      assert.equal((await fs.stat("/a/b")).isDirectory(), true);
      assert.equal((await fs.readFile("/a/b/c.txt")).toString(), "C");
    });
  });

  describe("relative paths", () => {
    it("terminates on a recursive relative mkdir", { timeout: 2000 }, async () => {
      const fs = createFs();
      assert.equal(await fs.mkdir("a/b", { recursive: true }), "a");
      assert.equal((await fs.stat("a/b")).isDirectory(), true);
    });
  });

  describe("VStats Temporal instants", () => {
    it("matches the millisecond times at runtime", async () => {
      const fs = createFs();
      await fs.writeFile("/f", "F");
      const stat = await fs.stat("/f");
      if (!globalThis.Temporal) return;
      assert.equal(stat.mtimeInstant.epochMilliseconds, Math.trunc(stat.mtimeMs));
      assert.equal(stat.atimeInstant.epochMilliseconds, Math.trunc(stat.atimeMs));
      assert.equal(stat.ctimeInstant.epochMilliseconds, Math.trunc(stat.ctimeMs));
      assert.equal(stat.birthtimeInstant.epochMilliseconds, Math.trunc(stat.birthtimeMs));
    });
  });
});
