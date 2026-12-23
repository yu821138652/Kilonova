import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;

async function resolveExistingDirectory(inputPath) {
  if (!inputPath || typeof inputPath !== 'string') return null;
  let current = path.resolve(inputPath.trim());
  for (let i = 0; i < 12; i += 1) {
    try {
      const stat = await fs.stat(current);
      if (stat.isDirectory()) return current;
    } catch {
      // keep walking up
    }
    const parent = path.dirname(current);
    if (!parent || parent === current) break;
    current = parent;
  }
  return null;
}

function buildWindowsPickerScript() {
  return `
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$code = @'
using System;
using System.Runtime.InteropServices;
using System.Windows.Forms;

namespace KilonovaNative {
  [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]
  internal class FileOpenDialogClass { }

  [ComImport, Guid("d57c7288-d4ad-4768-be02-9d969532d960"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  internal interface IFileOpenDialog {
    [PreserveSig] int Show(IntPtr hwndOwner);
    void SetFileTypes(uint cFileTypes, IntPtr rgFilterSpec);
    void SetFileTypeIndex(uint iFileType);
    void GetFileTypeIndex(out uint piFileType);
    void Advise(IntPtr pfde, out uint pdwCookie);
    void Unadvise(uint dwCookie);
    void SetOptions(uint fos);
    void GetOptions(out uint pfos);
    void SetDefaultFolder(IShellItem psi);
    void SetFolder(IShellItem psi);
    void GetFolder(out IShellItem ppsi);
    void GetCurrentSelection(out IShellItem ppsi);
    void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string pszName);
    void GetFileName(out IntPtr pszName);
    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string pszTitle);
    void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string pszText);
    void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string pszLabel);
    void GetResult(out IShellItem ppsi);
    void AddPlace(IShellItem psi, int fdap);
    void SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string pszDefaultExtension);
    void Close(int hr);
    void SetClientGuid(ref Guid guid);
    void ClearClientData();
    void SetFilter(IntPtr pFilter);
    void GetResults(out IntPtr ppenum);
    void GetSelectedItems(out IntPtr ppsai);
  }

  [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  internal interface IShellItem {
    void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);
    void GetParent(out IShellItem ppsi);
    void GetDisplayName(uint sigdnName, [MarshalAs(UnmanagedType.LPWStr)] out string ppszName);
    void GetAttributes(uint sfgaoMask, out uint psfgaoAttribs);
    void Compare(IShellItem psi, uint hint, out int piOrder);
  }

  public static class FolderPicker {
    private const uint FOS_PICKFOLDERS = 0x00000020;
    private const uint FOS_FORCEFILESYSTEM = 0x00000040;
    private const uint FOS_NOCHANGEDIR = 0x00000008;
    private const uint FOS_PATHMUSTEXIST = 0x00000800;
    private const uint SIGDN_FILESYSPATH = 0x80058000;
    private const int HR_CANCELLED = unchecked((int)0x800704C7);

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = true)]
    private static extern int SHCreateItemFromParsingName(
      string pszPath,
      IntPtr pbc,
      [MarshalAs(UnmanagedType.LPStruct)] Guid riid,
      out IShellItem ppv
    );

    public static string Pick(string initialDir, string title) {
      IFileOpenDialog dialog = (IFileOpenDialog)new FileOpenDialogClass();
      Form owner = new Form();
      try {
        owner.TopMost = true;
        owner.StartPosition = FormStartPosition.Manual;
        owner.Location = new System.Drawing.Point(-32000, -32000);
        owner.Size = new System.Drawing.Size(1, 1);
        owner.ShowInTaskbar = false;
        owner.Show();
        owner.Activate();

        uint options;
        dialog.GetOptions(out options);
        dialog.SetOptions(options | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST | FOS_NOCHANGEDIR);

        if (!string.IsNullOrWhiteSpace(title)) {
          dialog.SetTitle(title);
        }

        if (!string.IsNullOrWhiteSpace(initialDir)) {
          IShellItem initItem;
          Guid shellItemGuid = typeof(IShellItem).GUID;
          if (SHCreateItemFromParsingName(initialDir, IntPtr.Zero, shellItemGuid, out initItem) == 0 && initItem != null) {
            try {
              dialog.SetFolder(initItem);
            } finally {
              Marshal.ReleaseComObject(initItem);
            }
          }
        }

        int hr = dialog.Show(owner.Handle);
        if (hr == HR_CANCELLED) {
          return null;
        }
        if (hr != 0) {
          Marshal.ThrowExceptionForHR(hr);
        }

        IShellItem result;
        dialog.GetResult(out result);
        try {
          string selectedPath;
          result.GetDisplayName(SIGDN_FILESYSPATH, out selectedPath);
          return selectedPath;
        } finally {
          if (result != null) Marshal.ReleaseComObject(result);
        }
      } finally {
        owner.Close();
        owner.Dispose();
        Marshal.ReleaseComObject(dialog);
      }
    }
  }
}
'@
Add-Type -TypeDefinition $code -ReferencedAssemblies System.Windows.Forms, System.Drawing
$selected = [KilonovaNative.FolderPicker]::Pick($env:KILONOVA_PICK_INIT_DIR, $env:KILONOVA_PICK_TITLE)
if ([string]::IsNullOrEmpty($selected)) {
  [Console]::Out.WriteLine('KILONOVA_PICK_RESULT:{"cancelled":true,"path":null}')
} else {
  $obj = @{ cancelled = $false; path = $selected }
  [Console]::Out.WriteLine('KILONOVA_PICK_RESULT:' + ($obj | ConvertTo-Json -Compress))
}
`;
}

function runCommandWithOutput(command, args, { env = process.env, timeoutMs = DEFAULT_TIMEOUT_MS, spawnFn = spawn } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawnFn(command, args, {
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch {}
      reject(new Error('Folder picker timed out'));
    }, timeoutMs);

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => { stdout += chunk; });
    child.stderr?.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

export async function pickFolder({
  initialDir = '',
  title = '选择项目文件夹',
  platform = process.platform,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  spawnFn = spawn,
} = {}) {
  const safeInitial = (await resolveExistingDirectory(initialDir)) || '';
  const safeTitle = String(title || '选择项目文件夹').trim();

  if (platform === 'win32') {
    const script = buildWindowsPickerScript();
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const { code, stdout, stderr } = await runCommandWithOutput(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-STA', '-OutputFormat', 'Text', '-EncodedCommand', encoded],
      {
        env: {
          ...process.env,
          KILONOVA_PICK_INIT_DIR: safeInitial,
          KILONOVA_PICK_TITLE: safeTitle,
        },
        timeoutMs,
        spawnFn,
      },
    );
    if (code !== 0) {
      throw new Error(stderr.trim() || `Folder picker exited with code ${code}`);
    }
    const marker = 'KILONOVA_PICK_RESULT:';
    const markerIdx = stdout.lastIndexOf(marker);
    const raw = (markerIdx >= 0 ? stdout.slice(markerIdx + marker.length) : stdout).trim().split(/\r?\n/)[0]?.trim() || '';
    if (!raw) return { cancelled: true, path: null };
    const parsed = JSON.parse(raw);
    return {
      cancelled: Boolean(parsed.cancelled || !parsed.path),
      path: parsed.path ? String(parsed.path) : null,
    };
  }

  if (platform === 'darwin') {
    const cleanTitle = safeTitle.replace(/[\r\n\x00-\x1f\x7f]/g, ' ').trim() || '选择项目文件夹';
    const script = [
      'on run argv',
      '  set promptText to item 1 of argv',
      '  if (count of argv) >= 2 and (item 2 of argv) is not "" then',
      '    set initFolder to POSIX file (item 2 of argv)',
      '    return POSIX path of (choose folder with prompt promptText default location initFolder)',
      '  else',
      '    return POSIX path of (choose folder with prompt promptText)',
      '  end if',
      'end run',
    ].join('\n');
    const osascriptArgs = ['-e', script, '--', cleanTitle];
    if (safeInitial) {
      osascriptArgs.push(safeInitial);
    }
    const { code, stdout, stderr } = await runCommandWithOutput(
      'osascript',
      osascriptArgs,
      { timeoutMs, spawnFn },
    );
    if (code !== 0) {
      if (/-128|User canceled/i.test(stderr)) {
        return { cancelled: true, path: null };
      }
      throw new Error(stderr.trim() || `osascript exited with code ${code}`);
    }
    const picked = stdout.trim().replace(/\/+$/, '') || '/';
    return { cancelled: false, path: picked };
  }

  // Linux / Unix: prefer zenity, fall back to kdialog
  const linuxAttempts = [
    {
      cmd: 'zenity',
      args: [
        '--file-selection',
        '--directory',
        `--title=${safeTitle}`,
        ...(safeInitial ? [`--filename=${safeInitial.endsWith('/') ? safeInitial : `${safeInitial}/`}`] : []),
      ],
    },
    {
      cmd: 'kdialog',
      args: ['--getexistingdirectory', safeInitial || '.', '--title', safeTitle],
    },
  ];

  let lastErr = null;
  for (const attempt of linuxAttempts) {
    try {
      const { code, stdout, stderr } = await runCommandWithOutput(attempt.cmd, attempt.args, { timeoutMs, spawnFn });
      if (code === 0 && stdout.trim()) {
        return { cancelled: false, path: stdout.trim() };
      }
      if (code === 1) {
        return { cancelled: true, path: null };
      }
      lastErr = new Error(stderr.trim() || `${attempt.cmd} exited with code ${code}`);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        lastErr = err;
        continue;
      }
      throw err;
    }
  }
  throw lastErr || new Error('No native folder picker (zenity/kdialog) available on this system.');
}
