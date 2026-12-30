/*
 * win32_native.c — Bridge 桌面壳零依赖 Win32 原生加速扩展（纯 C / Node-API ABI 稳定）
 *
 * 设计目标：
 *   1. 零第三方头文件 / 库依赖：运行时从宿主进程（bridge-client.exe 或 node.exe）动态绑定 napi_* 符号，
 *      只需 Windows SDK + MSVC cl.exe 即可直接编译出 ~20KB 的 win32-native.node。
 *   2. 彻底消灭高频 PowerShell / netstat / schtasks 子进程冷启动（每次 300~1500ms → <0.5ms）：
 *      - clipboardReadFiles / clipboardWriteFiles：CF_HDROP + Preferred DropEffect 原生剪贴板文件复制/剪切
 *      - getListeningPids：GetExtendedTcpTable 微秒级查 TCP 监听端口所属 PID（IPv4 + IPv6）
 *      - listProcesses：Toolhelp32 + GetProcessTimes + NtQueryInformationProcess(60) 查进程运行时长与命令行
 *      - isTaskRegistered：Task Scheduler 2.0 COM (ITaskService) 零子进程查询计划任务是否已注册
 */

#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif
#define WIN32_LEAN_AND_MEAN

#include <windows.h>
#include <shellapi.h>
#include <shlobj.h>
#include <tlhelp32.h>
#include <winsock2.h>
#include <ws2tcpip.h>
#include <iphlpapi.h>
#include <objbase.h>
#include <oleauto.h>
#include <taskschd.h>
#include <stdint.h>
#include <stdbool.h>
#include <stdlib.h>
#include <wchar.h>

#pragma comment(lib, "user32.lib")
#pragma comment(lib, "shell32.lib")
#pragma comment(lib, "iphlpapi.lib")
#pragma comment(lib, "ole32.lib")
#pragma comment(lib, "oleaut32.lib")
#pragma comment(lib, "taskschd.lib")

/* ── 最小 Node-API v1 类型与动态符号表（ABI 永久稳定） ── */
typedef struct napi_env__* napi_env;
typedef struct napi_value__* napi_value;
typedef struct napi_callback_info__* napi_callback_info;
typedef napi_value (*napi_callback)(napi_env env, napi_callback_info info);

typedef enum {
  napi_ok = 0
} napi_status;

typedef enum {
  napi_default = 0
} napi_property_attributes;

#define NAPI_AUTO_LENGTH ((size_t)-1)

typedef struct {
  napi_status (*get_cb_info)(napi_env, napi_callback_info, size_t*, napi_value*, napi_value*, void**);
  napi_status (*get_undefined)(napi_env, napi_value*);
  napi_status (*get_null)(napi_env, napi_value*);
  napi_status (*get_boolean)(napi_env, bool, napi_value*);
  napi_status (*create_int32)(napi_env, int32_t, napi_value*);
  napi_status (*create_uint32)(napi_env, uint32_t, napi_value*);
  napi_status (*create_string_utf8)(napi_env, const char*, size_t, napi_value*);
  napi_status (*create_string_utf16)(napi_env, const uint16_t*, size_t, napi_value*);
  napi_status (*get_value_string_utf16)(napi_env, napi_value, uint16_t*, size_t, size_t*);
  napi_status (*get_value_bool)(napi_env, napi_value, bool*);
  napi_status (*get_value_int32)(napi_env, napi_value, int32_t*);
  napi_status (*is_array)(napi_env, napi_value, bool*);
  napi_status (*get_array_length)(napi_env, napi_value, uint32_t*);
  napi_status (*get_element)(napi_env, napi_value, uint32_t, napi_value*);
  napi_status (*set_element)(napi_env, napi_value, uint32_t, napi_value);
  napi_status (*create_array)(napi_env, napi_value*);
  napi_status (*create_object)(napi_env, napi_value*);
  napi_status (*set_named_property)(napi_env, napi_value, const char*, napi_value);
  napi_status (*create_function)(napi_env, const char*, size_t, napi_callback, void*, napi_value*);
  napi_status (*throw_error)(napi_env, const char*, const char*);
} NapiApi;

static NapiApi g_napi;
static INIT_ONCE g_napi_once = INIT_ONCE_STATIC_INIT;
static BOOL g_napi_ok = FALSE;

static FARPROC resolve_host_sym(HMODULE hExe, HMODULE hNodeDll, const char* name) {
  FARPROC p = hExe ? GetProcAddress(hExe, name) : NULL;
  if (!p && hNodeDll) p = GetProcAddress(hNodeDll, name);
  return p;
}

static BOOL CALLBACK init_napi_cb(PINIT_ONCE once, PVOID param, PVOID* ctx) {
  (void)once; (void)param; (void)ctx;
  HMODULE hExe = GetModuleHandleW(NULL);
  HMODULE hNode = GetModuleHandleW(L"node.dll");
  #define LOAD_SYM(field, sym) \
    *(FARPROC*)(&g_napi.field) = resolve_host_sym(hExe, hNode, sym); \
    if (!g_napi.field) return TRUE;

  LOAD_SYM(get_cb_info, "napi_get_cb_info");
  LOAD_SYM(get_undefined, "napi_get_undefined");
  LOAD_SYM(get_null, "napi_get_null");
  LOAD_SYM(get_boolean, "napi_get_boolean");
  LOAD_SYM(create_int32, "napi_create_int32");
  LOAD_SYM(create_uint32, "napi_create_uint32");
  LOAD_SYM(create_string_utf8, "napi_create_string_utf8");
  LOAD_SYM(create_string_utf16, "napi_create_string_utf16");
  LOAD_SYM(get_value_string_utf16, "napi_get_value_string_utf16");
  LOAD_SYM(get_value_bool, "napi_get_value_bool");
  LOAD_SYM(get_value_int32, "napi_get_value_int32");
  LOAD_SYM(is_array, "napi_is_array");
  LOAD_SYM(get_array_length, "napi_get_array_length");
  LOAD_SYM(get_element, "napi_get_element");
  LOAD_SYM(set_element, "napi_set_element");
  LOAD_SYM(create_array, "napi_create_array");
  LOAD_SYM(create_object, "napi_create_object");
  LOAD_SYM(set_named_property, "napi_set_named_property");
  LOAD_SYM(create_function, "napi_create_function");
  LOAD_SYM(throw_error, "napi_throw_error");
  #undef LOAD_SYM

  g_napi_ok = TRUE;
  return TRUE;
}

/* 读取 JS 字符串为堆分配的宽字符串（调用方 HeapFree） */
static WCHAR* get_wide_string(napi_env env, napi_value val, size_t* outLen) {
  size_t len = 0;
  if (g_napi.get_value_string_utf16(env, val, NULL, 0, &len) != napi_ok) return NULL;
  WCHAR* buf = (WCHAR*)HeapAlloc(GetProcessHeap(), 0, (len + 1) * sizeof(WCHAR));
  if (!buf) return NULL;
  size_t copied = 0;
  if (g_napi.get_value_string_utf16(env, val, (uint16_t*)buf, len + 1, &copied) != napi_ok) {
    HeapFree(GetProcessHeap(), 0, buf);
    return NULL;
  }
  buf[copied] = L'\0';
  if (outLen) *outLen = copied;
  return buf;
}

/* 剪贴板短暂被占用时做退避重试（与原 WinForms SetDataObject 10 次重试语义对齐） */
static BOOL open_clipboard_retry(void) {
  for (int i = 0; i < 10; i++) {
    if (OpenClipboard(NULL)) return TRUE;
    Sleep(20);
  }
  return FALSE;
}

/* ── 1. clipboardReadFiles() -> { paths: string[], cut: boolean } ── */
static napi_value fn_clipboard_read_files(napi_env env, napi_callback_info info) {
  (void)info;
  if (!open_clipboard_retry()) {
    g_napi.throw_error(env, "ECLIPBOARD", "Failed to open Windows clipboard");
    return NULL;
  }

  napi_value arr = NULL;
  g_napi.create_array(env, &arr);
  bool isCut = false;

  if (IsClipboardFormatAvailable(CF_HDROP)) {
    HANDLE hData = GetClipboardData(CF_HDROP);
    if (hData) {
      HDROP hDrop = (HDROP)GlobalLock(hData);
      if (hDrop) {
        UINT count = DragQueryFileW(hDrop, 0xFFFFFFFF, NULL, 0);
        uint32_t outIdx = 0;
        WCHAR stackBuf[520];
        for (UINT i = 0; i < count; i++) {
          UINT cch = DragQueryFileW(hDrop, i, NULL, 0);
          if (cch == 0) continue;
          WCHAR* pBuf = (cch + 1 <= 520)
            ? stackBuf
            : (WCHAR*)HeapAlloc(GetProcessHeap(), 0, (cch + 2) * sizeof(WCHAR));
          if (!pBuf) continue;
          UINT got = DragQueryFileW(hDrop, i, pBuf, cch + 1);
          if (got > 0) {
            napi_value jsStr = NULL;
            if (g_napi.create_string_utf16(env, (const uint16_t*)pBuf, got, &jsStr) == napi_ok && jsStr) {
              g_napi.set_element(env, arr, outIdx++, jsStr);
            }
          }
          if (pBuf != stackBuf) HeapFree(GetProcessHeap(), 0, pBuf);
        }
        GlobalUnlock(hData);
      }
    }

    UINT fmtEffect = RegisterClipboardFormatW(L"Preferred DropEffect");
    if (fmtEffect && IsClipboardFormatAvailable(fmtEffect)) {
      HANDLE hEff = GetClipboardData(fmtEffect);
      if (hEff && GlobalSize(hEff) >= sizeof(DWORD)) {
        const DWORD* pEff = (const DWORD*)GlobalLock(hEff);
        if (pEff) {
          /* 只有 MOVE(2) 位且无 COPY(1) 位才算剪切（与 file-clipboard.cjs 严格一致） */
          isCut = ((*pEff & 2U) != 0) && ((*pEff & 1U) == 0);
          GlobalUnlock(hEff);
        }
      }
    }
  }

  CloseClipboard();

  napi_value res = NULL, jsCut = NULL;
  g_napi.create_object(env, &res);
  g_napi.get_boolean(env, isCut, &jsCut);
  g_napi.set_named_property(env, res, "paths", arr);
  g_napi.set_named_property(env, res, "cut", jsCut);
  return res;
}

/* ── 2. clipboardWriteFiles(paths: string[], cut: boolean) -> boolean ── */
static napi_value fn_clipboard_write_files(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  g_napi.get_cb_info(env, info, &argc, argv, NULL, NULL);

  bool isArr = false;
  if (argc < 1 || g_napi.is_array(env, argv[0], &isArr) != napi_ok || !isArr) {
    g_napi.throw_error(env, "EINVAL", "paths must be an array of strings");
    return NULL;
  }
  uint32_t len = 0;
  g_napi.get_array_length(env, argv[0], &len);
  if (len == 0) {
    g_napi.throw_error(env, "EINVAL", "paths must not be empty");
    return NULL;
  }
  bool cut = false;
  if (argc >= 2) g_napi.get_value_bool(env, argv[1], &cut);

  HANDLE heap = GetProcessHeap();
  WCHAR** items = (WCHAR**)HeapAlloc(heap, HEAP_ZERO_MEMORY, len * sizeof(WCHAR*));
  size_t* lengths = (size_t*)HeapAlloc(heap, HEAP_ZERO_MEMORY, len * sizeof(size_t));
  if (!items || !lengths) {
    if (items) HeapFree(heap, 0, items);
    if (lengths) HeapFree(heap, 0, lengths);
    g_napi.throw_error(env, "ENOMEM", "Out of memory");
    return NULL;
  }

  size_t totalWchars = 1; /* 末尾双 '\0' 的第二个 '\0' */
  uint32_t validCount = 0;
  for (uint32_t i = 0; i < len; i++) {
    napi_value elem = NULL;
    if (g_napi.get_element(env, argv[0], i, &elem) != napi_ok) continue;
    size_t slen = 0;
    WCHAR* wstr = get_wide_string(env, elem, &slen);
    if (wstr && slen > 0) {
      items[validCount] = wstr;
      lengths[validCount] = slen;
      totalWchars += slen + 1;
      validCount++;
    } else if (wstr) {
      HeapFree(heap, 0, wstr);
    }
  }

  if (validCount == 0) {
    HeapFree(heap, 0, items);
    HeapFree(heap, 0, lengths);
    g_napi.throw_error(env, "EINVAL", "no valid file paths");
    return NULL;
  }

  SIZE_T dropBytes = sizeof(DROPFILES) + totalWchars * sizeof(WCHAR);
  HGLOBAL hDrop = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, dropBytes);
  HGLOBAL hEffect = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, sizeof(DWORD));
  if (!hDrop || !hEffect) {
    if (hDrop) GlobalFree(hDrop);
    if (hEffect) GlobalFree(hEffect);
    for (uint32_t i = 0; i < validCount; i++) HeapFree(heap, 0, items[i]);
    HeapFree(heap, 0, items);
    HeapFree(heap, 0, lengths);
    g_napi.throw_error(env, "ENOMEM", "GlobalAlloc failed");
    return NULL;
  }

  DROPFILES* df = (DROPFILES*)GlobalLock(hDrop);
  df->pFiles = sizeof(DROPFILES);
  df->fWide = TRUE;
  WCHAR* dst = (WCHAR*)((BYTE*)df + sizeof(DROPFILES));
  for (uint32_t i = 0; i < validCount; i++) {
    memcpy(dst, items[i], lengths[i] * sizeof(WCHAR));
    dst += lengths[i];
    *dst++ = L'\0';
    HeapFree(heap, 0, items[i]);
  }
  *dst = L'\0';
  GlobalUnlock(hDrop);

  HeapFree(heap, 0, items);
  HeapFree(heap, 0, lengths);

  DWORD* pEff = (DWORD*)GlobalLock(hEffect);
  /* Explorer 标准：剪切 = DROPEFFECT_MOVE(2)，复制 = COPY|LINK(5) */
  *pEff = cut ? 2U : 5U;
  GlobalUnlock(hEffect);

  if (!open_clipboard_retry()) {
    GlobalFree(hDrop);
    GlobalFree(hEffect);
    g_napi.throw_error(env, "ECLIPBOARD", "Failed to open Windows clipboard");
    return NULL;
  }

  BOOL ok = FALSE;
  if (EmptyClipboard()) {
    if (SetClipboardData(CF_HDROP, hDrop)) {
      hDrop = NULL; /* 所有权已移交系统 */
      ok = TRUE;
      UINT fmtEffect = RegisterClipboardFormatW(L"Preferred DropEffect");
      if (fmtEffect && SetClipboardData(fmtEffect, hEffect)) {
        hEffect = NULL;
      }
    }
  }
  CloseClipboard();

  if (hDrop) GlobalFree(hDrop);
  if (hEffect) GlobalFree(hEffect);

  if (!ok) {
    g_napi.throw_error(env, "ECLIPBOARD", "SetClipboardData failed");
    return NULL;
  }

  napi_value ret = NULL;
  g_napi.get_boolean(env, true, &ret);
  return ret;
}

/* ── 3. getListeningPids(port: number) -> number[] | null（NSI 权限受限时回 null，不假报空数组） ── */
static BOOL collect_tcp_listeners(int af, USHORT wantPort, DWORD* pids, uint32_t* count, uint32_t maxPids) {
  ULONG size = 0;
  DWORD rc = GetExtendedTcpTable(NULL, &size, FALSE, af, TCP_TABLE_OWNER_PID_LISTENER, 0);
  if (rc == NO_ERROR && size == 0) return TRUE;
  if (rc != ERROR_INSUFFICIENT_BUFFER || size == 0) return FALSE;

  void* buf = NULL;
  for (int attempt = 0; attempt < 3; attempt++) {
    size += 4096;
    buf = HeapAlloc(GetProcessHeap(), 0, size);
    if (!buf) return FALSE;
    rc = GetExtendedTcpTable(buf, &size, FALSE, af, TCP_TABLE_OWNER_PID_LISTENER, 0);
    if (rc != ERROR_INSUFFICIENT_BUFFER) break;
    HeapFree(GetProcessHeap(), 0, buf);
    buf = NULL;
  }
  if (rc != NO_ERROR || !buf) {
    if (buf) HeapFree(GetProcessHeap(), 0, buf);
    return FALSE;
  }

  if (af == AF_INET) {
    MIB_TCPTABLE_OWNER_PID* tbl = (MIB_TCPTABLE_OWNER_PID*)buf;
    for (DWORD i = 0; i < tbl->dwNumEntries; i++) {
      DWORD rawPort = tbl->table[i].dwLocalPort;
      USHORT port = (USHORT)(((rawPort & 0xFF) << 8) | ((rawPort >> 8) & 0xFF));
      DWORD pid = tbl->table[i].dwOwningPid;
      if (port == wantPort && pid > 4) {
        bool dup = false;
        for (uint32_t k = 0; k < *count; k++) if (pids[k] == pid) { dup = true; break; }
        if (!dup && *count < maxPids) pids[(*count)++] = pid;
      }
    }
  } else if (af == AF_INET6) {
    MIB_TCP6TABLE_OWNER_PID* tbl = (MIB_TCP6TABLE_OWNER_PID*)buf;
    for (DWORD i = 0; i < tbl->dwNumEntries; i++) {
      DWORD rawPort = tbl->table[i].dwLocalPort;
      USHORT port = (USHORT)(((rawPort & 0xFF) << 8) | ((rawPort >> 8) & 0xFF));
      DWORD pid = tbl->table[i].dwOwningPid;
      if (port == wantPort && pid > 4) {
        bool dup = false;
        for (uint32_t k = 0; k < *count; k++) if (pids[k] == pid) { dup = true; break; }
        if (!dup && *count < maxPids) pids[(*count)++] = pid;
      }
    }
  }
  HeapFree(GetProcessHeap(), 0, buf);
  return TRUE;
}

static napi_value fn_get_listening_pids(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  g_napi.get_cb_info(env, info, &argc, argv, NULL, NULL);
  int32_t port = 0;
  if (argc >= 1) g_napi.get_value_int32(env, argv[0], &port);

  if (port <= 0 || port > 65535) {
    napi_value arr = NULL;
    g_napi.create_array(env, &arr);
    return arr;
  }

  DWORD pids[64];
  uint32_t count = 0;
  BOOL ok4 = collect_tcp_listeners(AF_INET, (USHORT)port, pids, &count, 64);
  BOOL ok6 = collect_tcp_listeners(AF_INET6, (USHORT)port, pids, &count, 64);
  if (!ok4 && !ok6) {
    napi_value jsNull = NULL;
    g_napi.get_null(env, &jsNull);
    return jsNull;
  }

  napi_value arr = NULL;
  g_napi.create_array(env, &arr);
  for (uint32_t i = 0; i < count; i++) {
    napi_value v = NULL;
    g_napi.create_uint32(env, pids[i], &v);
    g_napi.set_element(env, arr, i, v);
  }
  return arr;
}

/* ── 4. listProcesses(filterNames?: string[], includePids?: number[]) ── */
typedef LONG (NTAPI *PFN_NtQueryInformationProcess)(
  HANDLE ProcessHandle,
  ULONG ProcessInformationClass,
  PVOID ProcessInformation,
  ULONG ProcessInformationLength,
  PULONG ReturnLength
);

typedef struct {
  USHORT Length;
  USHORT MaximumLength;
  PWSTR  Buffer;
} NT_UNICODE_STRING;

static PFN_NtQueryInformationProcess get_nt_query_proc(void) {
  static PFN_NtQueryInformationProcess s_fn = NULL;
  static BOOL s_tried = FALSE;
  if (!s_tried) {
    HMODULE hNtdll = GetModuleHandleW(L"ntdll.dll");
    if (hNtdll) s_fn = (PFN_NtQueryInformationProcess)GetProcAddress(hNtdll, "NtQueryInformationProcess");
    s_tried = TRUE;
  }
  return s_fn;
}

static uint64_t filetime_to_u64(FILETIME ft) {
  return ((uint64_t)ft.dwHighDateTime << 32) | (uint64_t)ft.dwLowDateTime;
}

static napi_value fn_list_processes(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2];
  g_napi.get_cb_info(env, info, &argc, argv, NULL, NULL);

  HANDLE heap = GetProcessHeap();
  WCHAR** wantNames = NULL;
  uint32_t nameCount = 0;
  DWORD* wantPids = NULL;
  uint32_t pidCount = 0;

  bool isArr = false;
  if (argc >= 1 && g_napi.is_array(env, argv[0], &isArr) == napi_ok && isArr) {
    uint32_t n = 0;
    g_napi.get_array_length(env, argv[0], &n);
    if (n > 0) {
      wantNames = (WCHAR**)HeapAlloc(heap, HEAP_ZERO_MEMORY, n * sizeof(WCHAR*));
      if (wantNames) {
        for (uint32_t i = 0; i < n; i++) {
          napi_value el = NULL;
          if (g_napi.get_element(env, argv[0], i, &el) == napi_ok) {
            WCHAR* s = get_wide_string(env, el, NULL);
            if (s) wantNames[nameCount++] = s;
          }
        }
      }
    }
  }
  isArr = false;
  if (argc >= 2 && g_napi.is_array(env, argv[1], &isArr) == napi_ok && isArr) {
    uint32_t n = 0;
    g_napi.get_array_length(env, argv[1], &n);
    if (n > 0) {
      wantPids = (DWORD*)HeapAlloc(heap, 0, n * sizeof(DWORD));
      if (wantPids) {
        for (uint32_t i = 0; i < n; i++) {
          napi_value el = NULL;
          int32_t p = 0;
          if (g_napi.get_element(env, argv[1], i, &el) == napi_ok && g_napi.get_value_int32(env, el, &p) == napi_ok && p > 0) {
            wantPids[pidCount++] = (DWORD)p;
          }
        }
      }
    }
  }

  const bool hasFilter = (nameCount > 0 || pidCount > 0);
  napi_value outArr = NULL;
  g_napi.create_array(env, &outArr);

  HANDLE snap = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snap != INVALID_HANDLE_VALUE) {
    PROCESSENTRY32W pe;
    pe.dwSize = sizeof(pe);
    FILETIME ftNow;
    GetSystemTimeAsFileTime(&ftNow);
    uint64_t nowTicks = filetime_to_u64(ftNow);
    PFN_NtQueryInformationProcess ntQuery = get_nt_query_proc();
    uint32_t outIdx = 0;

    if (Process32FirstW(snap, &pe)) {
      do {
        if (pe.th32ProcessID <= 4) continue;
        if (hasFilter) {
          bool matched = false;
          for (uint32_t i = 0; i < pidCount; i++) {
            if (wantPids[i] == pe.th32ProcessID) { matched = true; break; }
          }
          if (!matched) {
            for (uint32_t i = 0; i < nameCount; i++) {
              if (_wcsicmp(pe.szExeFile, wantNames[i]) == 0) { matched = true; break; }
            }
          }
          if (!matched) continue;
        }

        uint32_t uptimeSec = 0;
        napi_value jsCmd = NULL;
        HANDLE hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pe.th32ProcessID);
        if (hProc) {
          FILETIME ftCreate, ftExit, ftKernel, ftUser;
          if (GetProcessTimes(hProc, &ftCreate, &ftExit, &ftKernel, &ftUser)) {
            uint64_t cTicks = filetime_to_u64(ftCreate);
            if (nowTicks > cTicks) uptimeSec = (uint32_t)((nowTicks - cTicks) / 10000000ULL);
          }
          /* ProcessCommandLineInformation == 60 (Windows 8.1+) */
          if (ntQuery) {
            BYTE stackInfo[2048];
            ULONG retLen = 0;
            LONG status = ntQuery(hProc, 60, stackInfo, sizeof(stackInfo), &retLen);
            PVOID dynBuf = NULL;
            NT_UNICODE_STRING* ustr = NULL;
            if (status >= 0) {
              ustr = (NT_UNICODE_STRING*)stackInfo;
            } else if (retLen > sizeof(stackInfo) && retLen <= 256 * 1024) {
              dynBuf = HeapAlloc(heap, 0, retLen);
              if (dynBuf) {
                status = ntQuery(hProc, 60, dynBuf, retLen, &retLen);
                if (status >= 0) ustr = (NT_UNICODE_STRING*)dynBuf;
              }
            }
            if (ustr && ustr->Buffer && ustr->Length > 0) {
              g_napi.create_string_utf16(env, (const uint16_t*)ustr->Buffer, ustr->Length / sizeof(WCHAR), &jsCmd);
            }
            if (dynBuf) HeapFree(heap, 0, dynBuf);
          }
          CloseHandle(hProc);
        }

        if (!jsCmd) g_napi.create_string_utf8(env, "", 0, &jsCmd);
        napi_value obj = NULL, jsPid = NULL, jsName = NULL, jsUp = NULL;
        g_napi.create_object(env, &obj);
        g_napi.create_uint32(env, pe.th32ProcessID, &jsPid);
        g_napi.create_string_utf16(env, (const uint16_t*)pe.szExeFile, wcslen(pe.szExeFile), &jsName);
        g_napi.create_uint32(env, uptimeSec, &jsUp);
        g_napi.set_named_property(env, obj, "pid", jsPid);
        g_napi.set_named_property(env, obj, "name", jsName);
        g_napi.set_named_property(env, obj, "uptimeSec", jsUp);
        g_napi.set_named_property(env, obj, "commandLine", jsCmd);
        g_napi.set_element(env, outArr, outIdx++, obj);
      } while (Process32NextW(snap, &pe));
    }
    CloseHandle(snap);
  }

  if (wantNames) {
    for (uint32_t i = 0; i < nameCount; i++) HeapFree(heap, 0, wantNames[i]);
    HeapFree(heap, 0, wantNames);
  }
  if (wantPids) HeapFree(heap, 0, wantPids);

  return outArr;
}

/* ── 5. isTaskRegistered(taskName: string) -> boolean ── */
static napi_value fn_is_task_registered(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  g_napi.get_cb_info(env, info, &argc, argv, NULL, NULL);
  if (argc < 1) {
    napi_value f = NULL;
    g_napi.get_boolean(env, false, &f);
    return f;
  }
  size_t len = 0;
  WCHAR* name = get_wide_string(env, argv[0], &len);
  if (!name || len == 0) {
    if (name) HeapFree(GetProcessHeap(), 0, name);
    napi_value f = NULL;
    g_napi.get_boolean(env, false, &f);
    return f;
  }

  HRESULT hrInit = CoInitializeEx(NULL, COINIT_MULTITHREADED);
  const bool needUninit = (hrInit == S_OK || hrInit == S_FALSE);
  bool exists = false;

  ITaskService* pService = NULL;
  HRESULT hr = CoCreateInstance(&CLSID_TaskScheduler, NULL, CLSCTX_INPROC_SERVER, &IID_ITaskService, (void**)&pService);
  if (SUCCEEDED(hr) && pService) {
    VARIANT vEmpty;
    VariantInit(&vEmpty);
    hr = pService->lpVtbl->Connect(pService, vEmpty, vEmpty, vEmpty, vEmpty);
    if (SUCCEEDED(hr)) {
      BSTR bstrRoot = SysAllocString(L"\\");
      ITaskFolder* pRoot = NULL;
      if (bstrRoot && SUCCEEDED(pService->lpVtbl->GetFolder(pService, bstrRoot, &pRoot)) && pRoot) {
        BSTR bstrTask = SysAllocString(name);
        IRegisteredTask* pTask = NULL;
        if (bstrTask && SUCCEEDED(pRoot->lpVtbl->GetTask(pRoot, bstrTask, &pTask)) && pTask) {
          exists = true;
          pTask->lpVtbl->Release(pTask);
        }
        if (bstrTask) SysFreeString(bstrTask);
        pRoot->lpVtbl->Release(pRoot);
      }
      if (bstrRoot) SysFreeString(bstrRoot);
    }
    pService->lpVtbl->Release(pService);
  }

  if (needUninit) CoUninitialize();
  HeapFree(GetProcessHeap(), 0, name);

  napi_value ret = NULL;
  g_napi.get_boolean(env, exists, &ret);
  return ret;
}

static void export_fn(napi_env env, napi_value exports, const char* name, napi_callback cb) {
  napi_value fn = NULL;
  if (g_napi.create_function(env, name, NAPI_AUTO_LENGTH, cb, NULL, &fn) == napi_ok && fn) {
    g_napi.set_named_property(env, exports, name, fn);
  }
}

__declspec(dllexport) napi_value napi_register_module_v1(napi_env env, napi_value exports) {
  InitOnceExecuteOnce(&g_napi_once, init_napi_cb, NULL, NULL);
  if (!g_napi_ok) return exports;

  export_fn(env, exports, "clipboardReadFiles", fn_clipboard_read_files);
  export_fn(env, exports, "clipboardWriteFiles", fn_clipboard_write_files);
  export_fn(env, exports, "getListeningPids", fn_get_listening_pids);
  export_fn(env, exports, "listProcesses", fn_list_processes);
  export_fn(env, exports, "isTaskRegistered", fn_is_task_registered);
  return exports;
}
