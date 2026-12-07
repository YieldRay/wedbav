import { Buffer } from "node:buffer";
import type { Dirent, PathLike, Stats } from "node:fs";
import { dirname, relative } from "node:path/posix";
import { Readable } from "node:stream";
import { styleText } from "node:util";
import { type Dialect, Kysely, sql } from "kysely";
import { type DirEntry, type FsSubset, FULL_PATH, VDirent, VFSError, VStats } from "./abstract.ts";
import {
  createEtag,
  encodePathForSQL,
  isErrnoException,
  LIKE_ESCAPE,
  normalizePathLike,
  removeSuffixSlash,
} from "./utils.ts";

const DEFAULT_TABLE_NAME = "filesystem" as const;
type DEFAULT_TABLE_NAME = typeof DEFAULT_TABLE_NAME;

interface Database {
  [DEFAULT_TABLE_NAME]: FilesystemTable;
}

export interface FilesystemTable {
  // if path ends with /, it must be an explicit directory
  // if there is an explicit directory, its path must end with /
  // implicit directories DO NOT have rows
  path: string;
  created_at: number;
  modified_at: number;
  size: number;
  etag: string | null;
  content: Uint8Array | null;
}

export type DB_Type = "sqlite" | "mysql" | "pg";

class KyselyFs implements FsSubset {
  /** DO NOT use it directly, use $xxx */
  private readonly _tableName: string;
  private readonly _db: Kysely<Database>;
  private readonly _dbType: DB_Type;
  private readonly _ready: Promise<void>;
  /**
   * The current executor. Defaults to the root connection, but is swapped to a
   * transaction connection inside {@link _transaction} so all `$xxx` builders
   * transparently run within that transaction.
   */
  private _executor: Kysely<Database>;
  private get $insert() {
    return this._executor.insertInto(this._tableName as DEFAULT_TABLE_NAME);
  }
  private get $select() {
    return this._executor.selectFrom(this._tableName as DEFAULT_TABLE_NAME);
  }
  private get $delete() {
    return this._executor.deleteFrom(this._tableName as DEFAULT_TABLE_NAME);
  }
  private get $update() {
    return this._executor.updateTable(this._tableName as DEFAULT_TABLE_NAME);
  }

  /**
   * Build a `path LIKE '<prefix>%' ESCAPE '\'` condition. The `ESCAPE` clause is
   * required because {@link encodePathForSQL} escapes the LIKE wildcards `%`,
   * `_` (and `\` itself) with a backslash; without it those escapes would be
   * treated literally and paths containing `_`/`%` (e.g. `__MACOSX`) would fail
   * to match. `%` is appended raw so it stays a wildcard.
   */
  private _pathLikePrefix(prefix: string) {
    return sql<boolean>`path like ${`${encodePathForSQL(prefix)}%`} escape ${LIKE_ESCAPE}`;
  }

  /**
   * Run `fn` inside a transaction. While it runs, all `$xxx` builders on `this`
   * use the transaction connection so nested helpers join the same transaction.
   * Reentrant calls reuse the outer transaction.
   */
  private async _transaction<T>(fn: () => Promise<T>): Promise<T> {
    if (this._executor !== this._db) return fn(); // reuse outer transaction
    await this._ready; // schema must exist before the transaction connection opens
    return this._db.transaction().execute(async (trx) => {
      this._executor = trx;
      try {
        return await fn();
      } finally {
        this._executor = this._db;
      }
    });
  }

  constructor(
    dialect: Dialect,
    options: {
      /** @default DEFAULT_TABLE_NAME */
      tableName?: string | undefined;
      /** @default "sqlite" */
      dbType?: DB_Type | undefined;
    },
  ) {
    const { tableName = DEFAULT_TABLE_NAME, dbType = "sqlite" } = options;
    this._tableName = tableName;
    this._dbType = dbType;
    const db = new Kysely<Database>({
      dialect,
      log({ level, query, queryDurationMillis, ...event }) {
        if (level === "error") {
          console.error(styleText(["red"], `[${level}]`), `in ${queryDurationMillis}ms`);
        } else {
          console.log(styleText(["green"], `[${level}]`), `in ${queryDurationMillis}ms`);
        }
        console.log(styleText(["magenta"], query.sql), query.parameters.length ? query.parameters : "");
        if (level === "error") console.error(event);
        console.log();
      },
    });
    this._db = db;
    this._executor = db;

    // Create the schema if it does not exist. DDL is issued before any query, so
    // ordinary (non-transactional) operations observe it on the shared connection;
    // transactions additionally await `_ready`. Callers may also await `ready()`.
    this._ready = this._initSchema();
  }

  /** Resolves once the table (and, for Postgres, its prefix index) have been created. */
  ready(): Promise<void> {
    return this._ready;
  }

  private async _initSchema(): Promise<void> {
    await this._db.schema
      .createTable(this._tableName)
      .ifNotExists()
      .addColumn("path", "varchar(4096)", (col) => col.primaryKey())
      .addColumn("created_at", "bigint", (col) => col.notNull())
      .addColumn("modified_at", "bigint", (col) => col.notNull())
      .addColumn("size", "integer", (col) => col.notNull())
      .addColumn("etag", "varchar(1024)")
      .addColumn("content", this._dbType === "pg" ? "bytea" : "blob")
      .execute();

    // Prefix LIKE queries ("path LIKE 'dir/%'") drive readdir/rmdir/stat.
    // On Postgres a default b-tree index cannot serve prefix LIKE unless it uses
    // text_pattern_ops, so create such an index explicitly.
    if (this._dbType === "pg") {
      await sql`CREATE INDEX IF NOT EXISTS ${sql.ref(`${this._tableName}_path_pattern_idx`)} ON ${sql.table(
        this._tableName,
      )} (path ${sql.raw("text_pattern_ops")})`.execute(this._db);
    }
  }

  private async _getFileStats(fileKey: string): Promise<VStats | undefined> {
    const file = await this.$select
      .select(["created_at", "modified_at", "size", "etag"])
      .where("path", "=", fileKey)
      .executeTakeFirst();
    if (file) return new VStats(file, fileKey);
    return undefined;
  }
  private async _getExplicitDirStats(dirKey: string): Promise<VStats | undefined> {
    const dir = await this.$select.select(["created_at", "modified_at"]).where("path", "=", dirKey).executeTakeFirst();
    if (dir) return new VStats({ created_at: dir.created_at, modified_at: dir.modified_at, size: 0 }, dirKey, true);
    return undefined;
  }
  private async _getImplicitDirStats(dirKey: string): Promise<VStats | undefined> {
    const dirAgg = await this.$select
      .select(({ fn }) => [
        fn.min("created_at").as("created_at"),
        fn.max("modified_at").as("modified_at"),
        sql<number>`0`.as("size"),
      ])
      .where(this._pathLikePrefix(dirKey))
      .where((eb) => eb("path", "!=", dirKey))
      .executeTakeFirst();

    if (
      // created_at is null when there are no files in the directory
      dirAgg?.created_at
    )
      return new VStats(dirAgg, dirKey, true);

    // make sure root dir always exists
    if (dirKey === "/") return new VStats({ created_at: 0, modified_at: 0, size: 0 }, dirKey, true);
    return undefined;
  }

  private async _getDirStats(dirKey: string): Promise<VStats | undefined> {
    if (dirKey === "" || dirKey === "/") return this._getImplicitDirStats("/");

    // First, check explicit directory row
    const explicitDir = await this._getExplicitDirStats(dirKey);
    if (explicitDir) return explicitDir;
    // Then, check implicit directory from children
    const implicitDir = await this._getImplicitDirStats(dirKey);
    if (implicitDir) return implicitDir;
    return undefined;
  }

  async access(path: PathLike): Promise<void> {
    await this.stat(path);
  }

  async stat(path: PathLike): Promise<Stats> {
    const key = normalizePathLike(path);
    const isDir = key.endsWith("/");

    if (isDir) {
      const dirKey = `${removeSuffixSlash(key)}/`;
      const dir = await this._getDirStats(dirKey);
      if (dir) return dir;

      // intentionally not falling back to file lookup when path ends with /
      // const fileKey = removeSuffixSlash(key);
      // const file = await this._getFileStats(fileKey);
      // if (file) return file;

      throw new VFSError("no such file or directory", {
        syscall: "stat",
        code: "ENOENT",
        path,
      });
    }

    // path has no trailing slash — check file first, then directory
    const file = await this._getFileStats(key);
    if (file) return file;

    // then try directory
    const dirKey = `${key}/`;
    const dir = await this._getDirStats(dirKey);
    if (dir) return dir;

    throw new VFSError("no such file or directory", {
      syscall: "stat",
      code: "ENOENT",
      path,
    });
  }

  async copyFile(src: PathLike, dest: PathLike): Promise<void> {
    const srcKey = normalizePathLike(src);
    if (srcKey.endsWith("/")) {
      throw new VFSError("Cannot copy directory to file", { syscall: "copyfile", code: "EINVAL", path: dest });
    }

    const destKey = normalizePathLike(dest);
    if (destKey.endsWith("/")) {
      throw new VFSError("Cannot copy file to directory", { syscall: "copyfile", code: "EISDIR", path: dest });
    }

    await this._transaction(async () => {
      // The source is resolved first: a missing or directory source outranks
      // destination errors, matching the native copyFile error precedence.
      const file = await this.$select.select(["size", "content", "etag"]).where("path", "=", srcKey).executeTakeFirst();
      if (!file) {
        // A directory source without a trailing slash is still a directory.
        if (await this._getDirStats(`${srcKey}/`)) {
          throw new VFSError("Cannot copy directory to file", { syscall: "copyfile", code: "EISDIR", path: src });
        }
        throw new VFSError("no such file or directory", {
          syscall: "copyfile",
          code: "ENOENT",
          path: src,
        });
      }

      const destDirKey = `${destKey}/`;
      if (await this._getDirStats(destDirKey)) {
        throw new VFSError("Cannot copy file to directory", { syscall: "copyfile", code: "EISDIR", path: dest });
      }
      await this._assertNoFileAncestor(destKey, "copyfile", dest);

      const now = Date.now();
      await this.$insert
        .values({
          path: destKey,
          created_at: now,
          modified_at: now,
          size: file.size,
          content: file.content,
          etag: file.etag,
        })
        .onConflict((oc) =>
          oc.column("path").doUpdateSet({
            modified_at: now,
            size: file.size,
            content: file.content,
            etag: file.etag,
          }),
        )
        .execute();
    });
  }

  /**
   * Throw `ENOTDIR` when any ancestor of `key` is a file. A path below a file
   * has no valid parent directory; a row written there would be shadowed by
   * the file's own path.
   */
  private async _assertNoFileAncestor(key: string, syscall: string, path: PathLike): Promise<void> {
    const parents: string[] = [];
    let parent = dirname(key);
    while (parent !== "/" && parent !== "." && parent !== "") {
      parents.push(parent);
      parent = dirname(parent);
    }
    if (parents.length === 0) return;
    const found = await this.$select.select("path").where("path", "in", parents).executeTakeFirst();
    if (found) {
      throw new VFSError("not a directory", { syscall, code: "ENOTDIR", path });
    }
  }

  /**
   * The first directory on the chain from the root to `dirKey` that has no row
   * and no row below it. Implicit directories count as present. The returned
   * path has no storage trailing slash.
   */
  private async _firstMissingDir(dirKey: string): Promise<string | undefined> {
    const chain: string[] = [];
    let current = dirKey;
    while (current !== "/" && current !== "." && current !== "./" && current !== "") {
      chain.push(current);
      const parent = dirname(removeSuffixSlash(current));
      current = parent === "/" || parent === "." || parent === "" ? parent : `${parent}/`;
    }
    chain.reverse();
    for (const dir of chain) {
      if (!(await this._getDirStats(dir))) return removeSuffixSlash(dir);
    }
    return undefined;
  }

  /**
   * Asynchronously rename file at oldPath to the pathname provided as newPath. In the case that newPath already exists, it will be overwritten.
   * If there is a directory at newPath, an error will be raised instead.
   */
  async rename(oldPath: PathLike, newPath: PathLike): Promise<void> {
    const oldKey = normalizePathLike(oldPath);
    const newKey = normalizePathLike(newPath);
    const oldSourceKey = removeSuffixSlash(oldKey);
    const newDestKey = removeSuffixSlash(newKey);
    const oldDirKey = `${oldSourceKey}/`;
    const newDirKey = `${newDestKey}/`;

    await this._transaction(async () => {
      const sourceFile = await this._getFileStats(oldSourceKey);
      const sourceDir = await this._getDirStats(oldDirKey);

      if (!sourceFile && !sourceDir) {
        throw new VFSError("no such file or directory", { syscall: "rename", code: "ENOENT", path: oldPath });
      }

      // A file path ending in "/" names a directory that does not exist.
      if (sourceFile && oldKey.endsWith("/")) {
        throw new VFSError("not a directory", { syscall: "rename", code: "ENOTDIR", path: oldPath });
      }

      // Renaming a node to its own path is a no-op, in either spelling.
      if (oldSourceKey === newDestKey) {
        if (sourceFile && newKey.endsWith("/")) {
          throw new VFSError("not a directory", { syscall: "rename", code: "ENOTDIR", path: newPath });
        }
        return;
      }

      // A destination below a file has no parent directory.
      await this._assertNoFileAncestor(newDestKey, "rename", newPath);

      // A directory cannot move inside its own subtree; the rewrite would move
      // each row into a path the same rewrite is still changing.
      if (!sourceFile && newDestKey.startsWith(oldDirKey)) {
        throw new VFSError("invalid argument", { syscall: "rename", code: "EINVAL", path: newPath });
      }

      // A directory at the destination, explicit or implied by a child, is a conflict.
      if (await this._getDirStats(newDirKey)) {
        throw new VFSError(sourceFile ? "illegal operation on a directory" : "file exists", {
          syscall: "rename",
          code: sourceFile ? "EISDIR" : "EEXIST",
          path: newPath,
        });
      }

      if (sourceFile) {
        if (newKey.endsWith("/")) {
          throw new VFSError("not a directory", { syscall: "rename", code: "ENOTDIR", path: newPath });
        }
        // Overwrite an existing file at the destination (Node.js semantics).
        await this.$delete.where("path", "=", newDestKey).execute();
        await this.$update
          .set({ path: newDestKey, modified_at: Date.now() })
          .where("path", "=", oldSourceKey)
          .execute();
        return;
      }

      // A directory cannot replace a file.
      if (await this._getFileStats(newDestKey)) {
        throw new VFSError("not a directory", { syscall: "rename", code: "ENOTDIR", path: newPath });
      }

      const now = Date.now();
      // An explicit directory moves its own row; an implicit one has no row.
      await this.$update.set({ path: newDirKey, modified_at: now }).where("path", "=", oldDirKey).execute();
      const children = await this.$select
        .select(["path"])
        .where(this._pathLikePrefix(oldDirKey))
        .where("path", "!=", oldDirKey)
        .execute();
      for (const { path: childPath } of children) {
        // Anchored prefix replacement — do NOT use String.replace, which
        // rewrites the first occurrence anywhere in the path.
        const renamedPath = newDirKey + childPath.slice(oldDirKey.length);
        await this.$update.set({ path: renamedPath, modified_at: now }).where("path", "=", childPath).execute();
      }
    });
  }

  async rmdir(path: PathLike, options?: { recursive?: boolean }): Promise<void> {
    const fileKey = removeSuffixSlash(normalizePathLike(path));
    const dirKey = `${fileKey}/`;
    const recursive = options?.recursive ?? false;

    await this._transaction(async () => {
      if (await this._getFileStats(fileKey)) {
        throw new VFSError("not a directory", { syscall: "rmdir", code: "ENOTDIR", path });
      }

      if (!(await this._getDirStats(dirKey))) {
        throw new VFSError("no such file or directory", { syscall: "rmdir", code: "ENOENT", path });
      }

      if (!recursive) {
        // when not recursive, we should check if there are any children
        const hasChildren = await this.$select
          .select("path")
          .where(this._pathLikePrefix(dirKey))
          .where("path", "!=", dirKey)
          .executeTakeFirst();
        if (hasChildren) {
          throw new VFSError("directory not empty", { syscall: "rmdir", code: "ENOTEMPTY", path });
        }
      }

      // remove the explicit dir row and every descendant (the LIKE also matches dirKey)
      await this.$delete.where(this._pathLikePrefix(dirKey)).execute();
      await this.$delete.where("path", "=", dirKey).execute();
    });
  }

  async unlink(path: PathLike): Promise<void> {
    const key = normalizePathLike(path);
    if (key.endsWith("/")) {
      throw new VFSError("illegal operation on a directory", { syscall: "unlink", code: "EISDIR", path });
    }
    await this.$delete.where("path", "=", key).execute();
  }

  async rm(path: PathLike, options?: { recursive?: boolean | undefined; force?: boolean | undefined }): Promise<void> {
    const recursive = options?.recursive ?? false;
    const force = options?.force ?? false;

    const fileKey = removeSuffixSlash(normalizePathLike(path));
    const dirKey = `${fileKey}/`;

    try {
      const stat = await this.stat(path);
      if (stat.isDirectory()) {
        return this.rmdir(dirKey, { recursive });
      }
      await this.unlink(fileKey);
    } catch (err) {
      if (isErrnoException(err)) {
        if (force) return;
        throw new VFSError("no such file or directory", { syscall: "rm", code: "ENOENT", path });
      }
      throw err;
    }
  }

  /**
   * @returns Upon success, fulfills with undefined if recursive is false, or the first directory path created if recursive is true.
   */
  async mkdir(path: PathLike, options?: { recursive?: boolean | undefined } | null): Promise<string | undefined> {
    const recursive = options?.recursive ?? false;
    const fileKey = removeSuffixSlash(normalizePathLike(path));
    const dirKey = `${fileKey}/`;

    if (await this._getFileStats(fileKey)) {
      throw new VFSError("file exists", { syscall: "mkdir", code: "EEXIST", path });
    }
    await this._assertNoFileAncestor(fileKey, "mkdir", path);

    if (await this._getDirStats(dirKey)) {
      if (recursive) return undefined;
      throw new VFSError("file exists", { syscall: "mkdir", code: "EEXIST", path });
    }

    if (!recursive) {
      // check if parent dir exists
      const parentDirKey = `${dirname(dirKey)}/`;
      if (
        parentDirKey !== "./" &&
        parentDirKey !== "//" &&
        // ./ and // both mean root dir, which always exists
        !(await this._getDirStats(parentDirKey))
      ) {
        throw new VFSError("no such file or directory", { syscall: "mkdir", code: "ENOENT", path });
      }
    }

    const firstCreated = recursive ? await this._firstMissingDir(dirKey) : undefined;
    const now = Date.now();
    await this.$insert
      .values({
        path: dirKey,
        created_at: now,
        modified_at: now,
        size: 0,
        etag: "",
        content: null,
      })
      .execute();

    return firstCreated;
  }

  async readdir(path: PathLike, options?: { withFileTypes?: false; recursive?: boolean }): Promise<string[]>;
  async readdir(path: PathLike, options: { withFileTypes: true; recursive?: boolean }): Promise<Dirent[]>;
  async readdir(
    path: PathLike,
    options?: { withFileTypes?: boolean; recursive?: boolean },
  ): Promise<string[] | Dirent[]> {
    const withFileTypes = options?.withFileTypes || false;
    const recursive = options?.recursive || false;

    const fileKey = removeSuffixSlash(normalizePathLike(path));
    const dirKey = `${fileKey}/`;

    // Check that the path exists and is a directory
    if (await this._getFileStats(fileKey)) {
      throw new VFSError("not a directory", { syscall: "readdir", code: "ENOTDIR", path });
    }
    if (!(await this._getDirStats(dirKey))) {
      throw new VFSError("no such file or directory", { syscall: "readdir", code: "ENOENT", path });
    }

    const allFiles = await this.$select
      .select(["path", "created_at", "modified_at", "size"])
      .where(this._pathLikePrefix(dirKey))
      .execute();

    // Collect full paths for files and directories to return.
    const fileSet = new Set<string>();
    const dirSet = new Set<string>();

    for (const entry of allFiles) {
      const fullPath = entry.path;
      if (fullPath === dirKey) continue; // skip the directory itself if explicitly stored

      const isDir = fullPath.endsWith("/");
      const rel = relative(dirKey, fullPath);

      if (recursive) {
        // Return every entry under dirKey
        if (isDir) dirSet.add(removeSuffixSlash(fullPath));
        else fileSet.add(fullPath);

        // Add all ancestor directories by scanning the relative path
        const relNoSlash = removeSuffixSlash(rel);
        if (relNoSlash) {
          let idx = -1;
          // biome-ignore lint/suspicious/noAssignInExpressions: it's intended
          while ((idx = relNoSlash.indexOf("/", idx + 1)) !== -1) {
            const dirRel = relNoSlash.slice(0, idx);
            if (dirRel) dirSet.add(dirKey + dirRel);
          }
        }
        continue;
      }

      // Non-recursive: only immediate children
      if (isDir) {
        // Immediate child directory name is the first segment
        const first = rel.split("/")[0] || "";
        if (first) dirSet.add(removeSuffixSlash(dirKey + first));
      } else {
        if (rel.includes("/")) {
          // Nested file -> synthesize top-level dir entry
          const first = rel.split("/")[0];
          if (first) dirSet.add(removeSuffixSlash(dirKey + first));
        } else {
          // Immediate file
          fileSet.add(dirKey + rel);
        }
      }
    }

    // Build VDirent list (order not guaranteed; sort for stability)
    const dirents: VDirent[] = [
      ...Array.from(dirSet)
        .sort()
        .map((d) => new VDirent(dirKey, d, true)),
      ...Array.from(fileSet)
        .sort()
        .map((f) => new VDirent(dirKey, f)),
    ] satisfies Dirent[];

    if (withFileTypes) {
      return dirents;
    }
    // Return names relative to dirKey (may include subpaths if recursive)
    const result = dirents.map((d) => d[FULL_PATH].replace(dirKey, "") as string);
    return result;
  }

  async writeFile(file: PathLike, data: string | Uint8Array): Promise<void> {
    const fileKey = removeSuffixSlash(normalizePathLike(file));
    const dirKey = `${fileKey}/`;
    if (await this._getDirStats(dirKey)) {
      throw new VFSError("illegal operation on a directory", { syscall: "writeFile", code: "EISDIR", path: file });
    }
    await this._assertNoFileAncestor(fileKey, "writeFile", file);

    const now = Date.now();
    const content = Buffer.from(data);
    const size = content.byteLength;
    const etag = await createEtag(content);

    await this.$insert
      .values({
        path: fileKey,
        created_at: now,
        modified_at: now,
        size: size,
        content: content,
        etag,
      })
      .onConflict((oc) =>
        oc.column("path").doUpdateSet({
          modified_at: now,
          size: size,
          content: content,
          etag,
        }),
      )
      .execute();
  }

  async readFile(path: PathLike): Promise<Buffer>;
  async readFile(path: PathLike, options: { encoding: string }): Promise<string>;
  async readFile(path: PathLike, options?: { encoding?: string }): Promise<Buffer | string> {
    const fileKey = removeSuffixSlash(normalizePathLike(path));
    const encoding = options?.encoding;
    const file = await this.$select.select("content").where("path", "=", fileKey).executeTakeFirst();

    if (!file) {
      // Check if it's a directory before throwing ENOENT
      if (await this._getDirStats(`${fileKey}/`)) {
        throw new VFSError("illegal operation on a directory", {
          syscall: "readFile",
          code: "EISDIR",
          path,
        });
      }
      throw new VFSError("no such file or directory", {
        syscall: "readFile",
        code: "ENOENT",
        path,
      });
    }

    // A file path ending in "/" names a directory that does not exist.
    if (String(path).endsWith("/")) {
      throw new VFSError("not a directory", { syscall: "readFile", code: "ENOTDIR", path });
    }

    if (!file.content) {
      if (encoding) return "";
      return Buffer.from([]);
    }

    if (encoding) return new TextDecoder(encoding).decode(file.content);
    return Buffer.from(file.content);
  }

  /**
   * Recursively read every entry under `dir` in a single query. Files are
   * returned with their content; directories (explicit rows and directories
   * inferred from nested file paths) are returned with `isDirectory: true` and
   * no content. Each `name` is relative to `dir` and may contain `/`.
   *
   * Throws `ENOTDIR` when `dir` points at a file, and `ENOENT` when it does not
   * exist.
   */
  async _readDirMany(dir: PathLike): Promise<DirEntry[]> {
    const fileKey = removeSuffixSlash(normalizePathLike(dir));
    const dirKey = `${fileKey}/`;

    if (await this._getFileStats(fileKey)) {
      throw new VFSError("not a directory", { syscall: "readdir", code: "ENOTDIR", path: dir });
    }
    if (!(await this._getDirStats(dirKey))) {
      throw new VFSError("no such file or directory", { syscall: "readdir", code: "ENOENT", path: dir });
    }

    // Single scan of everything under dirKey.
    const rows = await this.$select.select(["path", "content"]).where(this._pathLikePrefix(dirKey)).execute();

    const files: DirEntry[] = [];
    const dirNames = new Set<string>();
    for (const row of rows) {
      if (row.path === dirKey) continue; // the directory itself
      const rel = relative(dirKey, row.path);
      if (row.path.endsWith("/")) {
        // explicit directory row
        dirNames.add(removeSuffixSlash(rel));
      } else {
        files.push({ name: rel, content: row.content ? Buffer.from(row.content) : Buffer.from([]) });
      }
      // Record every ancestor directory implied by this entry's path.
      const relNoSlash = removeSuffixSlash(rel);
      let idx = -1;
      // biome-ignore lint/suspicious/noAssignInExpressions: intended
      while ((idx = relNoSlash.indexOf("/", idx + 1)) !== -1) {
        dirNames.add(relNoSlash.slice(0, idx));
      }
    }

    const dirs: DirEntry[] = Array.from(dirNames).map((name) => ({ name, isDirectory: true }));
    return [...dirs, ...files];
  }

  /**
   * Write many entries into `dir` in a single transaction, using one multi-row
   * upsert. Each entry is written at `dir + entry.name`; `isDirectory` entries
   * create a directory row (path ending in `/`), others write `content` (empty
   * when omitted). Mirrors {@link writeFile} semantics (upsert; `EISDIR` when a
   * file target collides with an existing directory).
   */
  async _writeDirMany(dir: PathLike, entries: DirEntry[]): Promise<void> {
    if (entries.length === 0) return;

    const dirKey = `${removeSuffixSlash(normalizePathLike(dir))}/`;
    const now = Date.now();

    // Build the target rows up front. Each name is a path relative to dir;
    // normalize it against dirKey so "a/b.txt" and "./b.txt" resolve correctly.
    // Directory entries get a trailing-slash key with null content.
    const values = await Promise.all(
      entries.map(async (entry) => {
        const key = removeSuffixSlash(normalizePathLike(dirKey + entry.name));
        if (entry.isDirectory) {
          return { path: `${key}/`, created_at: now, modified_at: now, size: 0, content: null, etag: "" };
        }
        const content = Buffer.from(entry.content ?? new Uint8Array());
        return {
          path: key,
          created_at: now,
          modified_at: now,
          size: content.byteLength,
          content,
          etag: await createEtag(content),
        };
      }),
    );

    await this._transaction(async () => {
      // A file target collides with a directory when an explicit dir row exists
      // (path = key + "/") or a file lives under it — both covered by the single
      // prefix match `path LIKE key + "/%"`.
      const fileKeys = values.filter((v) => !v.path.endsWith("/")).map((v) => v.path);
      if (fileKeys.length) {
        const collision = await this.$select
          .select("path")
          .where((eb) => eb.or(fileKeys.map((key) => this._pathLikePrefix(`${key}/`))))
          .executeTakeFirst();
        if (collision) {
          throw new VFSError("illegal operation on a directory", {
            syscall: "writeFile",
            code: "EISDIR",
            path: collision.path,
          });
        }
      }

      // Single multi-row upsert. On conflict, pull the incoming values from the
      // virtual `excluded` row so each conflicting row updates with its own data.
      await this.$insert
        .values(values)
        .onConflict((oc) =>
          oc.column("path").doUpdateSet((eb) => ({
            modified_at: eb.ref("excluded.modified_at"),
            size: eb.ref("excluded.size"),
            content: eb.ref("excluded.content"),
            etag: eb.ref("excluded.etag"),
          })),
        )
        .execute();
    });
  }

  createReadStream(path: PathLike): Readable {
    const fileKey = removeSuffixSlash(normalizePathLike(path));
    const select = this.$select.select.bind(this.$select);
    let offset = 1; // SQLite BLOBs are 1-indexed

    const stream = new Readable({
      async read(size) {
        const part = await select(
          //! substr is supported by SQLite, MySQL, and PostgreSQL
          sql<Uint8Array>`substr(content, ${offset}, ${size})`.as("content"),
        )
          .where("path", "=", fileKey)
          .executeTakeFirst();

        if (!part?.content || part.content.byteLength === 0) {
          this.push(null);
        } else {
          this.push(Buffer.from(part.content));
          // Advance by the number of bytes actually returned, not the requested
          // size — substr() may return fewer bytes than requested near EOF.
          offset += part.content.byteLength;
        }
      },
      highWaterMark: 1024 * 1024, // 1MB chunks, each chunk may be one query to SQLite
      objectMode: false,
    });

    return stream;
  }
}

export const createKyselyFs = (...args: ConstructorParameters<typeof KyselyFs>) => new KyselyFs(...args);
