// What kman asks of Windows that Node has no call for. Only kernel32.dll and advapi32.dll are loaded, which Windows takes
// from its own folder whatever is in the current one.
import fs from "node:fs";
import { createRequire } from "node:module";

type Argument = bigint | number | Uint8Array;
type FFI = {
  dlopen: (library: string, signatures: Record<string, { arguments: string[]; return: string }>) => { functions: Record<string, (...args: Argument[]) => number | bigint> };
  getRawPointer: (of: Uint8Array) => bigint;
};

// A bundle finds this module only by asking at run time.
const ffi = () => createRequire(process.execPath)("node:ffi") as FFI;

const wide = (text: string) => Buffer.from(`${text}\0`, "utf16le");

// Makes a file that only this user can open, and puts text in it. Windows ignores the modes that Node gives a file, so
// it is made with an access list, before the text is in it.
export function writePrivate(file: string, text: string): void {
  const { dlopen, getRawPointer } = ffi();
  const kernel = dlopen("kernel32.dll", {
    GetCurrentProcess: { arguments: [], return: "pointer" },
    GetLastError: { arguments: [], return: "u32" },
    CloseHandle: { arguments: ["pointer"], return: "i32" },
    LocalFree: { arguments: ["pointer"], return: "pointer" },
    CreateFileW: { arguments: ["buffer", "u32", "u32", "buffer", "u32", "u32", "pointer"], return: "pointer" },
  }).functions;
  const security = dlopen("advapi32.dll", {
    OpenProcessToken: { arguments: ["pointer", "u32", "buffer"], return: "i32" },
    GetTokenInformation: { arguments: ["pointer", "i32", "buffer", "u32", "buffer"], return: "i32" },
    ConvertStringSecurityDescriptorToSecurityDescriptorW: { arguments: ["buffer", "u32", "buffer", "pointer"], return: "i32" },
  }).functions;
  const check = (what: string, ok: number | bigint) => {
    if (!ok) throw new Error(`${what} failed with error ${kernel["GetLastError"]()}`);
  };

  const [TOKEN_QUERY, TokenUser] = [8, 1];
  const token = Buffer.alloc(8);
  check("OpenProcessToken", security["OpenProcessToken"](kernel["GetCurrentProcess"](), TOKEN_QUERY, token));
  const user = Buffer.alloc(256); // begins with a pointer to the user's SID, which follows it
  try {
    check("GetTokenInformation", security["GetTokenInformation"](token.readBigUInt64LE(), TokenUser, user, user.length, Buffer.alloc(4)));
  } finally {
    kernel["CloseHandle"](token.readBigUInt64LE());
  }
  const sid = sidText(user.subarray(Number(user.readBigUInt64LE() - getRawPointer(user))));

  const descriptor = Buffer.alloc(8);
  check("ConvertStringSecurityDescriptorToSecurityDescriptorW", security["ConvertStringSecurityDescriptorToSecurityDescriptorW"](wide(`D:P(A;;FA;;;${sid})`), 1, descriptor, 0n));
  try {
    const attributes = Buffer.alloc(24);
    attributes.writeUInt32LE(attributes.length);
    descriptor.copy(attributes, 8);
    const [GENERIC_WRITE, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, INVALID_HANDLE] = [0x4000_0000, 1, 0x80, 0xffff_ffff_ffff_ffffn];
    const handle = BigInt(kernel["CreateFileW"](wide(file), GENERIC_WRITE, 0, attributes, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, 0n));
    check("CreateFileW", handle === INVALID_HANDLE || handle === -1n ? 0 : 1);
    kernel["CloseHandle"](handle);
  } finally {
    kernel["LocalFree"](descriptor.readBigUInt64LE());
  }
  fs.writeFileSync(file, text, { flag: "r+" });
}

// A SID as SDDL writes it, such as S-1-5-21-….
export function sidText(sid: Buffer): string {
  const parts = Array.from({ length: sid[1] }, (_, i) => sid.readUInt32LE(8 + 4 * i));
  return ["S", sid[0], sid.readUIntBE(2, 6), ...parts].join("-");
}

// Whether the Service Control Manager started this process.
export function startedByServiceManager(): boolean {
  const { CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, CloseHandle } = ffi().dlopen("kernel32.dll", {
    CreateToolhelp32Snapshot: { arguments: ["u32", "u32"], return: "pointer" },
    Process32FirstW: { arguments: ["pointer", "buffer"], return: "i32" },
    Process32NextW: { arguments: ["pointer", "buffer"], return: "i32" },
    CloseHandle: { arguments: ["pointer"], return: "i32" },
  }).functions;
  const TH32CS_SNAPPROCESS = 2;
  const snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  const entry = Buffer.alloc(568); // a PROCESSENTRY32W: its size, at 8 the process, at 44 the name of its executable
  entry.writeUInt32LE(entry.length);
  try {
    for (let more = Process32FirstW(snapshot, entry); more; more = Process32NextW(snapshot, entry)) {
      if (entry.readUInt32LE(8) === process.ppid) return entry.toString("utf16le", 44).split("\0", 1)[0].toLowerCase() === "services.exe";
    }
    return false;
  } finally {
    CloseHandle(snapshot);
  }
}

// Writes an error to the Application event log, where the operator of a service looks: its stderr goes nowhere.
export function logEvent(text: string): void {
  const { dlopen, getRawPointer } = ffi();
  const { RegisterEventSourceW, ReportEventW, DeregisterEventSource } = dlopen("advapi32.dll", {
    RegisterEventSourceW: { arguments: ["pointer", "buffer"], return: "pointer" },
    ReportEventW: { arguments: ["pointer", "u16", "u16", "u32", "pointer", "u16", "u32", "buffer", "pointer"], return: "i32" },
    DeregisterEventSource: { arguments: ["pointer"], return: "i32" },
  }).functions;
  const log = RegisterEventSourceW(0n, wide("kman"));
  if (!log) return;
  const EVENTLOG_ERROR_TYPE = 1;
  const message = wide(text);
  const messages = Buffer.alloc(8);
  messages.writeBigUInt64LE(getRawPointer(message));
  ReportEventW(log, EVENTLOG_ERROR_TYPE, 0, 1, 0n, 1, 0, messages, 0n);
  DeregisterEventSource(log);
}
