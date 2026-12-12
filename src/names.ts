import { lstatSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";

export function validName(name: string): boolean {
  return (
    name.length > 0 &&
    name.trim() === name &&
    !name.startsWith(".") &&
    !/[\\/:\x00-\x1f\x7f]/.test(name) &&
    !Object.hasOwn(Object.prototype, name) &&
    Buffer.byteLength(name) <= 240
  );
}

export function checkedName(name: string, kind = "resource"): string {
  if (!validName(name)) throw new Error(`Invalid ${kind} name. Use a single non-hidden path component.`);
  return name;
}

export function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return !!rel && !rel.startsWith(".." + sep) && rel !== ".." && !rel.startsWith(sep);
}

/** Do not follow an existing link out of a managed directory, even a dangling one. */
export function checkParents(root: string, path: string) {
  if (!within(root, path)) throw new Error(`Outside managed directory: ${path}`);
  for (let p = dirname(resolve(path)); within(root, p); p = dirname(p)) {
    const stat = lstatSync(p, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error(`Expected a real directory: ${p}`);
  }
}
