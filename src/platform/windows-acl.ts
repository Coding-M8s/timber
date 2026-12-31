import { win32 } from "node:path";

/** Accounts besides the person that private storage may grant: SYSTEM and Administrators. */
const trustedServiceSids = ["S-1-5-18", "S-1-5-32-544"];

export interface WindowsAce { type: number; flags: number; sid: string | null }
export type WindowsPrivacyProblem = "Unexpected owner" | "Nonprivate ACL" | "Unsupported ACL entry";
export interface WindowsSecurity { owner: string | null; dacl: WindowsAce[] | null }

const accessAllowed = 0x00;
const accessAllowedCallback = 0x09;
/** Deny entries never grant access, whatever their layout. */
const accessDenied = new Set([0x01, 0x06, 0x0a, 0x0c]);
const daclPresent = 0x0004;
const daclProtected = 0x1000;
const selfRelative = 0x8000;
const fullControl = 0x1f01ff;
/** Files and folders made inside a private folder start with the same access. */
const inheritedByChildren = 0x03;

function malformed(): never { throw new Error("Malformed security descriptor"); }

function sidAt(bytes: Uint8Array, offset: number): string {
  if (offset < 0 || offset + 8 > bytes.length) malformed();
  const revision = bytes[offset]!;
  const count = bytes[offset + 1]!;
  if (revision !== 1 || count > 15 || offset + 8 + count * 4 > bytes.length) malformed();
  let authority = 0;
  for (let index = 2; index < 8; index++) authority = authority * 256 + bytes[offset + index]!;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const parts = [`S-1-${authority}`];
  for (let index = 0; index < count; index++) parts.push(String(view.getUint32(offset + 8 + index * 4, true)));
  return parts.join("-");
}

/** Read the owner and DACL of a self-relative security descriptor, refusing anything out of bounds. */
export function parseSecurityDescriptor(bytes: Uint8Array): WindowsSecurity {
  if (bytes.length < 20 || bytes[0] !== 1) malformed();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const control = view.getUint16(2, true);
  if ((control & selfRelative) === 0) malformed();
  const ownerOffset = view.getUint32(4, true);
  const daclOffset = view.getUint32(16, true);
  const owner = ownerOffset === 0 ? null : sidAt(bytes, ownerOffset);
  if ((control & daclPresent) === 0 || daclOffset === 0) return { owner, dacl: null };
  if (daclOffset + 8 > bytes.length) malformed();
  const aclSize = view.getUint16(daclOffset + 2, true);
  const count = view.getUint16(daclOffset + 4, true);
  const end = daclOffset + aclSize;
  if (aclSize < 8 || end > bytes.length) malformed();
  const dacl: WindowsAce[] = [];
  let offset = daclOffset + 8;
  for (let index = 0; index < count; index++) {
    if (offset + 4 > end) malformed();
    const type = bytes[offset]!;
    const flags = bytes[offset + 1]!;
    const size = view.getUint16(offset + 2, true);
    if (size < 4 || offset + size > end) malformed();
    const hasSid = type === accessAllowed || type === accessAllowedCallback;
    if (hasSid && size < 16) malformed();
    dacl.push({ type, flags, sid: hasSid ? sidAt(bytes.subarray(0, offset + size), offset + 8) : null });
    offset += size;
  }
  return { owner, dacl };
}

/**
 * The person owns it and every allow entry, inherited or not, names the person, SYSTEM or
 * Administrators. A missing DACL and allow entries of other layouts are refused.
 */
export function privateAclProblem(security: WindowsSecurity, user: string): WindowsPrivacyProblem | null {
  if (security.owner !== user) return "Unexpected owner";
  if (security.dacl === null) return "Nonprivate ACL";
  for (const ace of security.dacl) {
    if (accessDenied.has(ace.type)) continue;
    if (ace.sid === null) return "Unsupported ACL entry";
    if (ace.sid !== user && !trustedServiceSids.includes(ace.sid)) return "Nonprivate ACL";
  }
  return null;
}

function sidBytes(sid: string): Buffer {
  const [, , authority, ...parts] = sid.split("-").map(Number);
  const bytes = Buffer.alloc(8 + parts.length * 4);
  bytes[0] = 1;
  bytes[1] = parts.length;
  bytes.writeUIntBE(authority!, 2, 6);
  parts.forEach((part, index) => bytes.writeUInt32LE(part, 8 + index * 4));
  return bytes;
}

/** A self-relative descriptor that gives full control to the person, SYSTEM and Administrators, and inherits nothing. */
export function privateSecurityDescriptor(user: string, directory: boolean): Uint8Array {
  const owner = sidBytes(user);
  const entries = [user, ...trustedServiceSids].map(sid => {
    const account = sidBytes(sid);
    const entry = Buffer.alloc(8);
    entry[0] = accessAllowed;
    entry[1] = directory ? inheritedByChildren : 0;
    entry.writeUInt16LE(8 + account.length, 2);
    entry.writeUInt32LE(fullControl, 4);
    return Buffer.concat([entry, account]);
  });
  const dacl = Buffer.concat([Buffer.alloc(8), ...entries]);
  dacl[0] = 2;
  dacl.writeUInt16LE(dacl.length, 2);
  dacl.writeUInt16LE(entries.length, 4);
  const header = Buffer.alloc(20);
  header[0] = 1;
  header.writeUInt16LE(selfRelative | daclPresent | daclProtected, 2);
  header.writeUInt32LE(header.length, 4);
  header.writeUInt32LE(header.length + owner.length, 16);
  return new Uint8Array(Buffer.concat([header, owner, dacl]));
}

/* Windows API access through bun:ffi, loaded only on Windows. */

const ownerSecurity = 0x1;
const daclSecurity = 0x4;
const protectedDaclSecurity = 0x80000000;
const reparsePoint = 0x400;
const directoryAttribute = 0x10;
const invalidAttributes = 0xffffffff;
const tokenQuery = 0x8;
const tokenUser = 1;

interface Native {
  attributes(path: Buffer): number;
  security(path: Buffer, buffer: Uint8Array, needed: Uint32Array): boolean;
  protect(path: Buffer, parts: number, descriptor: Uint8Array): boolean;
  user: string;
}

let native: Promise<Native> | undefined;

function wide(value: string): Buffer { return Buffer.from(`${value}\0`, "utf16le"); }

async function loadNative(): Promise<Native> {
  const { dlopen, FFIType, ptr } = await import("bun:ffi");
  const advapi = dlopen("advapi32.dll", {
    GetFileSecurityW: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
    SetFileSecurityW: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
    OpenProcessToken: { args: [FFIType.i64, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
    GetTokenInformation: { args: [FFIType.i64, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
  });
  const kernel = dlopen("kernel32.dll", {
    GetFileAttributesW: { args: [FFIType.ptr], returns: FFIType.u32 },
    GetCurrentProcess: { args: [], returns: FFIType.i64 },
    CloseHandle: { args: [FFIType.i64], returns: FFIType.i32 },
  });
  const handle = new BigUint64Array(1);
  if (!advapi.symbols.OpenProcessToken(kernel.symbols.GetCurrentProcess(), tokenQuery, ptr(handle))) {
    throw new Error("Cannot read the current account");
  }
  const token = handle[0]!;
  const info = new Uint8Array(1024);
  const length = new Uint32Array(1);
  let read: number;
  try { read = advapi.symbols.GetTokenInformation(token, tokenUser, ptr(info), info.length, ptr(length)); }
  finally { kernel.symbols.CloseHandle(token); }
  if (!read) throw new Error("Cannot read the current account");
  // TOKEN_USER starts with a pointer to a SID stored later in the same buffer.
  const sidPointer = new DataView(info.buffer).getBigUint64(0, true);
  const sidOffset = Number(sidPointer - BigInt(ptr(info)));
  if (sidOffset < 0 || sidOffset >= Math.min(length[0]!, info.length)) throw new Error("Cannot read the current account");
  const user = sidAt(info.subarray(0, length[0]!), sidOffset);
  return {
    attributes: path => kernel.symbols.GetFileAttributesW(ptr(path)),
    security: (path, buffer, needed) => advapi.symbols.GetFileSecurityW(
      ptr(path), ownerSecurity | daclSecurity, ptr(buffer), buffer.length, ptr(needed)) !== 0,
    protect: (path, parts, descriptor) => advapi.symbols.SetFileSecurityW(ptr(path), parts, ptr(descriptor)) !== 0,
    user,
  };
}

async function windowsApi(): Promise<Native> {
  native ??= loadNative();
  try { return await native; }
  catch (error) { native = undefined; throw error; }
}

/** The path for the Windows API and whether it is a folder; a link or a missing path is refused. */
function inspected(api: Native, path: string): { name: Buffer; directory: boolean } {
  const name = wide(win32.toNamespacedPath(win32.resolve(path)));
  const attributes = api.attributes(name);
  if (attributes === invalidAttributes) throw new Error("Cannot read private storage");
  if ((attributes & reparsePoint) !== 0) throw new Error("Redirected private storage");
  return { name, directory: (attributes & directoryAttribute) !== 0 };
}

/** Why one path is not private, checked in this process, or null; throws a short reason when that cannot be read. */
export async function windowsPrivacyProblem(path: string): Promise<WindowsPrivacyProblem | null> {
  const api = await windowsApi();
  const { name } = inspected(api, path);
  const needed = new Uint32Array(1);
  let buffer = new Uint8Array(4096);
  if (!api.security(name, buffer, needed)) {
    if (needed[0]! <= buffer.length || needed[0]! > 1 << 20) throw new Error("Cannot read private storage ACL");
    buffer = new Uint8Array(needed[0]!);
    if (!api.security(name, buffer, needed)) throw new Error("Cannot read private storage ACL");
  }
  return privateAclProblem(parseSecurityDescriptor(buffer), api.user);
}

/** Check one path in this process; throws a short reason when it is not private. */
export async function assertWindowsPrivateAcl(path: string): Promise<void> {
  const problem = await windowsPrivacyProblem(path);
  if (problem !== null) throw new Error(problem);
}

/** Make new, empty storage private in this process, then check it. */
export async function protectWindowsPath(path: string): Promise<void> {
  const api = await windowsApi();
  const { name, directory } = inspected(api, path);
  const descriptor = privateSecurityDescriptor(api.user, directory);
  // Access first: it lets the person take over what an administrator's session created for the group.
  if (!api.protect(name, (daclSecurity | protectedDaclSecurity) >>> 0, descriptor)
    || (await windowsPrivacyProblem(path) === "Unexpected owner" && !api.protect(name, ownerSecurity, descriptor))) {
    throw new Error("Cannot set private storage ACL");
  }
  await assertWindowsPrivateAcl(path);
}
