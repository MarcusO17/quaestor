import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Opens an image file in the OS default photo viewer (e.g. Windows Photos) so the
 * user can read receipt details at full resolution while reviewing/editing rows.
 */
export function openImageViewer(filePath: string): void {
  const abs = path.resolve(filePath);
  if (!fs.existsSync(abs)) {
    throw new Error(`Image file not found: ${abs}`);
  }

  if (process.platform === "win32") {
    const child = spawn("cmd.exe", ["/c", "start", "", abs], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.unref();
  } else if (process.platform === "darwin") {
    const child = spawn("open", [abs], { detached: true, stdio: "ignore" });
    child.unref();
  } else {
    const child = spawn("xdg-open", [abs], { detached: true, stdio: "ignore" });
    child.unref();
  }
}

function runPowerShell(script: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-STA", "-Command", script],
      { windowsHide: true, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          reject(new Error(stderr.trim() || err.message));
          return;
        }
        resolve(stdout.trim());
      },
    );
  });
}

function psSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function resolveInitialDir(initialDir?: string): string {
  const cwd = path.resolve(process.cwd());
  if (initialDir) {
    const abs = path.resolve(initialDir);
    try {
      if (abs !== cwd && fs.existsSync(abs) && fs.statSync(abs).isDirectory()) {
        return abs;
      }
    } catch {
      // Fallback to regular user folder
    }
  }

  const home = os.homedir();
  const regularDirs = [
    path.join(home, "Downloads"),
    path.join(home, "Pictures"),
    path.join(home, "Documents"),
    home,
  ];
  for (const candidate of regularDirs) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
        return candidate;
      }
    } catch {
      // Try next
    }
  }

  return cwd;
}

/**
 * Opens the native Windows Explorer multi-file picker for receipt/table images.
 * Returns selected absolute file paths (or an empty array if cancelled).
 */
export async function pickImagesDialog(initialDir?: string): Promise<string[]> {
  if (process.platform !== "win32") {
    throw new Error("Native Explorer picker is only available on Windows.");
  }

  const startDir = psSingleQuote(resolveInitialDir(initialDir));
  const script = [
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "Add-Type -AssemblyName System.Windows.Forms",
    "$owner = New-Object System.Windows.Forms.Form",
    "$owner.TopMost = $true",
    "$dialog = New-Object System.Windows.Forms.OpenFileDialog",
    "$dialog.Title = 'Select receipt photos or PDFs'",
    "$dialog.Filter = 'Images & PDFs (*.jpg;*.jpeg;*.png;*.webp;*.gif;*.bmp;*.pdf)|*.jpg;*.jpeg;*.png;*.webp;*.gif;*.bmp;*.pdf|PDF files (*.pdf)|*.pdf|Images (*.jpg;*.jpeg;*.png;*.webp;*.gif;*.bmp)|*.jpg;*.jpeg;*.png;*.webp;*.gif;*.bmp|All files (*.*)|*.*'",
    "$dialog.Multiselect = $true",
    `$dialog.InitialDirectory = ${startDir}`,
    "$result = $dialog.ShowDialog($owner)",
    "$owner.Dispose()",
    "if ($result -eq [System.Windows.Forms.DialogResult]::OK) {",
    "  ConvertTo-Json -InputObject @($dialog.FileNames) -Compress",
    "}",
  ].join("; ");

  const output = await runPowerShell(script);
  if (!output) {
    return [];
  }

  const parsed = JSON.parse(output) as string | string[];
  return Array.isArray(parsed) ? parsed : [parsed];
}

/**
 * Opens the modern Windows Explorer dialog to pick a folder.
 * Uses `OpenFileDialog` in folder-selection mode so it shows the full Windows Explorer
 * UI (address bar, Quick Access, search) instead of the legacy tree-only dialog.
 * Returns the selected folder path, or `null` if cancelled.
 */
export async function pickFolderDialog(
  initialDir?: string,
): Promise<string | null> {
  if (process.platform !== "win32") {
    throw new Error("Native Explorer picker is only available on Windows.");
  }

  const startDir = psSingleQuote(resolveInitialDir(initialDir));
  const script = [
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "Add-Type -AssemblyName System.Windows.Forms",
    "$owner = New-Object System.Windows.Forms.Form",
    "$owner.TopMost = $true",
    "$dialog = New-Object System.Windows.Forms.OpenFileDialog",
    "$dialog.Title = 'Select folder containing receipt photos or PDFs'",
    "$dialog.Filter = 'Folders|*.none'",
    "$dialog.ValidateNames = $false",
    "$dialog.CheckFileExists = $false",
    "$dialog.CheckPathExists = $true",
    "$dialog.FileName = 'Folder Selection.'",
    `$dialog.InitialDirectory = ${startDir}`,
    "$result = $dialog.ShowDialog($owner)",
    "$owner.Dispose()",
    "if ($result -eq [System.Windows.Forms.DialogResult]::OK -and $dialog.FileName) {",
    "  $folder = [System.IO.Path]::GetDirectoryName($dialog.FileName)",
    "  if ($folder) { ConvertTo-Json -InputObject $folder -Compress }",
    "}",
  ].join("; ");

  const output = await runPowerShell(script);
  if (!output) {
    return null;
  }

  return JSON.parse(output) as string;
}
