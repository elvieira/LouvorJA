import { ipcMain, BrowserWindow, app, net, shell } from "electron";
import { autoUpdater, UpdateCheckResult } from "electron-updater";
import * as fs from "fs";
import * as path from "path";

autoUpdater.autoDownload = false;
autoUpdater.autoInstallOnAppQuit = true;
autoUpdater.fullChangelog = true;

export interface AppReleaseInfo {
  version: string;
  publishedAt?: string;
  title?: string;
  notes: string;
}

function parseSemver(v: string): number[] {
  const clean = v.replace(/^v/, "").split("-")[0];
  return clean.split(".").map((part) => parseInt(part, 10) || 0);
}

export function compareSemver(v1: string, v2: string): number {
  const p1 = parseSemver(v1);
  const p2 = parseSemver(v2);
  for (let i = 0; i < Math.max(p1.length, p2.length); i++) {
    const num1 = p1[i] || 0;
    const num2 = p2[i] || 0;
    if (num1 > num2) return 1;
    if (num1 < num2) return -1;
  }
  return 0;
}

function isVersionGreater(v1: string, v2: string): boolean {
  return compareSemver(v1, v2) > 0;
}

export async function fetchReleasesFromGitHub(
  fromVersion?: string,
  toVersion?: string,
): Promise<AppReleaseInfo[]> {
  const repos = [
    { owner: "louvorja", repo: "flute-app" },
    { owner: "elvieira", repo: "LouvorJA" },
  ];

  const allReleasesMap = new Map<string, AppReleaseInfo>();

  for (const { owner, repo } of repos) {
    try {
      const url = `https://api.github.com/repos/${owner}/${repo}/releases?per_page=30`;
      const res = await net.fetch(url, {
        headers: {
          "User-Agent": "LouvorJA-App",
          Accept: "application/vnd.github.v3+json",
        },
      });

      if (!res.ok) {
        continue;
      }

      const list = (await res.json()) as Array<Record<string, unknown>>;
      if (!Array.isArray(list)) continue;

      for (const item of list) {
        if (item.draft || item.prerelease) continue;
        const rawTag = String(item.tag_name || "").replace(/^v/, "").trim();
        if (!rawTag) continue;

        if (fromVersion && compareSemver(rawTag, fromVersion) <= 0) {
          continue;
        }

        if (toVersion && compareSemver(rawTag, toVersion) > 0) {
          continue;
        }

        if (!allReleasesMap.has(rawTag)) {
          allReleasesMap.set(rawTag, {
            version: rawTag,
            publishedAt: item.published_at ? String(item.published_at) : undefined,
            title: item.name ? String(item.name) : `v${rawTag}`,
            notes: item.body ? String(item.body) : "",
          });
        }
      }
    } catch (e) {
      console.warn(`[Updater] Não foi possível buscar releases de ${owner}/${repo}:`, (e as Error).message);
    }
  }

  return Array.from(allReleasesMap.values()).sort((a, b) => compareSemver(b.version, a.version));
}

async function buildReleasesList(
  currentVer: string,
  targetVer: string,
  rawReleaseNotes?: unknown,
  releaseDate?: string,
  releaseName?: string | null,
): Promise<AppReleaseInfo[]> {
  let releases = await fetchReleasesFromGitHub(currentVer, targetVer);
  if (releases.length === 0 && rawReleaseNotes) {
    if (Array.isArray(rawReleaseNotes)) {
      releases = rawReleaseNotes.map((item: Record<string, unknown>) => ({
        version: String(item.version || ""),
        publishedAt: releaseDate,
        title: `v${item.version}`,
        notes: (item.note as string) || "",
      }));
    } else if (typeof rawReleaseNotes === "string") {
      releases = [
        {
          version: targetVer,
          publishedAt: releaseDate,
          title: releaseName || `v${targetVer}`,
          notes: rawReleaseNotes,
        },
      ];
    }
  }
  return releases;
}

const notifyWindows = (channel: string, data: unknown) => {
  BrowserWindow.getAllWindows().forEach((win) => {
    if (!win.isDestroyed()) {
      win.webContents.send(channel, data);
    }
  });
};

interface GitHubAssetInfo {
  name: string;
  browser_download_url: string;
  size: number;
}

interface GitHubLatestRelease {
  version: string;
  releaseDate?: string;
  releaseName?: string;
  releaseNotes: string;
  assets: GitHubAssetInfo[];
}

interface PendingManualUpdate {
  version: string;
  assetName: string;
  downloadUrl: string;
  totalSize: number;
  downloadedPath: string | null;
}

let pendingManualUpdate: PendingManualUpdate | null = null;
let isCheckingMultiRepo = false;
let checkPromise: Promise<UpdateCheckResult | null> | null = null;

async function fetchLatestGitHubRelease(owner: string, repo: string): Promise<GitHubLatestRelease | null> {
  try {
    const url = `https://api.github.com/repos/${owner}/${repo}/releases/latest`;
    const res = await net.fetch(url, {
      headers: {
        "User-Agent": "LouvorJA-App",
        Accept: "application/vnd.github.v3+json",
      },
    });

    if (!res.ok) return null;

    const item = (await res.json()) as Record<string, unknown>;
    if (!item || item.draft || item.prerelease) return null;

    const version = String(item.tag_name || "").replace(/^v/, "").trim();
    if (!version) return null;

    const rawAssets = Array.isArray(item.assets) ? (item.assets as Array<Record<string, unknown>>) : [];
    const assets: GitHubAssetInfo[] = rawAssets
      .filter((a) => a && typeof a.name === "string" && typeof a.browser_download_url === "string")
      .map((a) => ({
        name: String(a.name),
        browser_download_url: String(a.browser_download_url),
        size: Number(a.size) || 0,
      }));

    return {
      version,
      releaseDate: item.published_at ? String(item.published_at) : undefined,
      releaseName: item.name ? String(item.name) : `v${version}`,
      releaseNotes: item.body ? String(item.body) : "",
      assets,
    };
  } catch (err) {
    console.warn(`[Updater] Falha ao consultar release latest de ${owner}/${repo}:`, (err as Error).message);
    return null;
  }
}

function isTauriOrManualRelease(assets: GitHubAssetInfo[]): boolean {
  const names = assets.map((a) => a.name.toLowerCase());
  const hasElectronManifest = names.some((n) => n === "latest.yml" || n === "latest-mac.yml" || n === "latest-linux.yml");
  const hasTauriManifest = names.includes("latest.json");
  return hasTauriManifest || !hasElectronManifest;
}

function selectManualInstallerAsset(assets: GitHubAssetInfo[]): GitHubAssetInfo | null {
  const candidates = assets.filter((a) => {
    const lower = a.name.toLowerCase();
    return (
      !lower.endsWith(".sig") &&
      !lower.endsWith(".blockmap") &&
      !lower.endsWith(".sha256") &&
      !lower.endsWith(".txt") &&
      !lower.endsWith(".json") &&
      !lower.endsWith(".yml") &&
      !lower.endsWith(".yaml")
    );
  });

  if (process.platform === "win32") {
    return (
      candidates.find((a) => a.name.toLowerCase().includes("setup") && a.name.toLowerCase().endsWith(".exe")) ||
      candidates.find((a) => a.name.toLowerCase().endsWith(".exe") && !a.name.toLowerCase().includes("uninstall")) ||
      candidates.find((a) => a.name.toLowerCase().endsWith(".msi")) ||
      null
    );
  }

  if (process.platform === "darwin") {
    const dmgs = candidates.filter((a) => a.name.toLowerCase().endsWith(".dmg"));
    if (process.arch === "arm64") {
      return (
        dmgs.find((a) => /arm64|aarch64/i.test(a.name)) ||
        dmgs[0] ||
        null
      );
    }
    return (
      dmgs.find((a) => /x64|x86_64|amd64/i.test(a.name)) ||
      dmgs.find((a) => !/arm64|aarch64/i.test(a.name)) ||
      dmgs[0] ||
      null
    );
  }

  // Linux
  return (
    candidates.find((a) => a.name.toLowerCase().endsWith(".appimage")) ||
    candidates.find((a) => a.name.toLowerCase().endsWith(".deb")) ||
    candidates.find((a) => a.name.toLowerCase().endsWith(".rpm")) ||
    null
  );
}

export async function checkForUpdatesMultiRepo(): Promise<UpdateCheckResult | null> {
  if (checkPromise) {
    return checkPromise;
  }
  checkPromise = doCheckForUpdatesMultiRepo().finally(() => {
    checkPromise = null;
  });
  return checkPromise;
}

async function doCheckForUpdatesMultiRepo(): Promise<UpdateCheckResult | null> {
  isCheckingMultiRepo = true;
  let winningResult: UpdateCheckResult | null = null;
  let fluteResult: UpdateCheckResult | null = null;
  let fluteError: Error | null = null;
  let louvorResult: UpdateCheckResult | null = null;
  let louvorError: Error | null = null;

  try {
    const currentVer = app.getVersion();

    // 0. Verifica se louvorja/flute-app já possui uma release oficial (latest, não prerelease) do novo app Tauri
    const fluteLatest = await fetchLatestGitHubRelease("louvorja", "flute-app");
    if (fluteLatest && isVersionGreater(fluteLatest.version, currentVer) && isTauriOrManualRelease(fluteLatest.assets)) {
      const installerAsset = selectManualInstallerAsset(fluteLatest.assets);
      if (installerAsset) {
        console.log(`[Updater] Nova versão Tauri detectada em louvorja/flute-app: ${fluteLatest.version} (${installerAsset.name})`);
        pendingManualUpdate = {
          version: fluteLatest.version,
          assetName: installerAsset.name,
          downloadUrl: installerAsset.browser_download_url,
          totalSize: installerAsset.size,
          downloadedPath: null,
        };

        const releases = await buildReleasesList(
          currentVer,
          fluteLatest.version,
          fluteLatest.releaseNotes,
          fluteLatest.releaseDate,
          fluteLatest.releaseName,
        );

        notifyWindows("update-available", {
          version: fluteLatest.version,
          currentVersion: currentVer,
          releaseDate: fluteLatest.releaseDate,
          releaseNotes: fluteLatest.releaseNotes,
          releases,
          requiresManualInstall: true,
          installerName: installerAsset.name,
        });

        return {
          isUpdateAvailable: true,
          updateInfo: {
            version: fluteLatest.version,
            releaseDate: fluteLatest.releaseDate || new Date().toISOString(),
            releaseNotes: fluteLatest.releaseNotes,
            releaseName: fluteLatest.releaseName,
          },
        } as unknown as UpdateCheckResult;
      }
    }

    pendingManualUpdate = null;

    // 1. Tenta o repositório da futura migração via electron-updater (louvorja/flute-app)
    try {
      console.log("[Updater] Verificando repositório de migração: louvorja/flute-app");
      autoUpdater.setFeedURL({ provider: "github", owner: "louvorja", repo: "flute-app" });
      fluteResult = await autoUpdater.checkForUpdates();
    } catch (err) {
      fluteError = err as Error;
      console.log("[Updater] Falha ao verificar louvorja/flute-app (pode não ter releases ainda):", fluteError.message);
    }

    // 2. Se o flute-app tiver atualização disponível:
    if (fluteResult && fluteResult.isUpdateAvailable) {
      // Verifica também o repositório legado (elvieira/LouvorJA) para garantir que pegamos a versão mais recente
      try {
        console.log("[Updater] Verificando repositório elvieira/LouvorJA para comparação");
        autoUpdater.setFeedURL({ provider: "github", owner: "elvieira", repo: "LouvorJA" });
        louvorResult = await autoUpdater.checkForUpdates();
      } catch (err) {
        louvorError = err as Error;
        console.log("[Updater] Falha ao verificar elvieira/LouvorJA para comparação:", louvorError.message);
      }

      if (
        louvorResult &&
        louvorResult.isUpdateAvailable &&
        isVersionGreater(louvorResult.updateInfo.version, fluteResult.updateInfo.version)
      ) {
        console.log(
          `[Updater] elvieira/LouvorJA possui versão superior (${louvorResult.updateInfo.version} > ${fluteResult.updateInfo.version})`,
        );
        winningResult = louvorResult;
      } else {
        // flute-app é prioritário (ou tem versão igual/superior)
        console.log(`[Updater] louvorja/flute-app selecionado com versão ${fluteResult.updateInfo.version}`);
        if (louvorResult) {
          // Re-aponta o feed para o flute-app para garantir que o downloadUpdate baixe dele
          autoUpdater.setFeedURL({ provider: "github", owner: "louvorja", repo: "flute-app" });
          winningResult = await autoUpdater.checkForUpdates();
        } else {
          winningResult = fluteResult;
        }
      }
    } else {
      // 3. Se flute-app não tem atualização (não lançado, erro 404 ou versão já atualizada), verifica elvieira/LouvorJA
      try {
        console.log("[Updater] Verificando repositório legado: elvieira/LouvorJA");
        autoUpdater.setFeedURL({ provider: "github", owner: "elvieira", repo: "LouvorJA" });
        louvorResult = await autoUpdater.checkForUpdates();
        winningResult = louvorResult;
      } catch (err) {
        louvorError = err as Error;
        console.log("[Updater] Falha ao verificar elvieira/LouvorJA:", louvorError.message);
      }
    }

    // Avalia o resultado final
    if (winningResult && winningResult.isUpdateAvailable) {
      console.log("[Updater] Atualização disponível encontrada:", winningResult.updateInfo.version);
      const currentVer = app.getVersion();
      const targetVer = winningResult.updateInfo.version;
      const releases = await buildReleasesList(
        currentVer,
        targetVer,
        winningResult.updateInfo.releaseNotes,
        winningResult.updateInfo.releaseDate,
        winningResult.updateInfo.releaseName,
      );

      notifyWindows("update-available", {
        version: targetVer,
        currentVersion: currentVer,
        releaseDate: winningResult.updateInfo.releaseDate,
        releaseNotes: winningResult.updateInfo.releaseNotes,
        releases,
      });
      return winningResult;
    }

    // Se pelo menos um repositório respondeu com sucesso (mas sem nova versão disponível)
    if (louvorResult || fluteResult) {
      const versionInfo = (winningResult || louvorResult || fluteResult)?.updateInfo?.version || autoUpdater.currentVersion?.format() || "";
      console.log("[Updater] Nenhuma atualização disponível. Versão atual é a mais recente:", versionInfo);
      notifyWindows("update-not-available", {
        version: versionInfo,
        currentVersion: app.getVersion(),
      });
      return winningResult || louvorResult || fluteResult;
    }

    // Se ambos falharam com erro (ex: offline)
    if (fluteError && louvorError) {
      const finalError = louvorError || fluteError;
      console.error("[Updater] Todos os repositórios falharam ao verificar atualizações:", finalError.message);
      notifyWindows("update-error", {
        message: finalError.message,
      });
      throw finalError;
    }

    // Se estiver em modo de desenvolvimento (!app.isPackaged), o electron-updater não verifica por padrão.
    // Consultamos diretamente as releases do GitHub para detectar atualizações reais e alimentar a interface:
    if (!app.isPackaged) {
      console.log("[Updater] Modo de desenvolvimento: buscando releases reais no GitHub...");
      const currentVer = app.getVersion();
      const releases = await fetchReleasesFromGitHub(currentVer);

      if (releases.length > 0 && compareSemver(releases[0].version, currentVer) > 0) {
        const latest = releases[0];
        const targetVer = latest.version;
        console.log(`[Updater] [Dev] Atualização encontrada no GitHub: ${currentVer} -> ${targetVer}`);

        notifyWindows("update-available", {
          version: targetVer,
          currentVersion: currentVer,
          releaseDate: latest.publishedAt || new Date().toISOString(),
          releaseNotes: latest.notes || "",
          releases,
        });

        return {
          isUpdateAvailable: true,
          updateInfo: {
            version: targetVer,
            releaseDate: latest.publishedAt || new Date().toISOString(),
            releaseNotes: latest.notes || "",
          },
        } as unknown as UpdateCheckResult;
      } 
      console.log(`[Updater] [Dev] Nenhuma versão superior a ${currentVer} encontrada no GitHub.`);
      notifyWindows("update-not-available", {
        version: currentVer,
        currentVersion: currentVer,
      });
      return {
        isUpdateAvailable: false,
        updateInfo: {
          version: currentVer,
        },
      } as unknown as UpdateCheckResult;
      
    }

    console.log("[Updater] Nenhum resultado retornado.");
    return null;
  } finally {
    isCheckingMultiRepo = false;
  }
}

export function setupUpdater() {
  autoUpdater.on("update-available", async (info) => {
    console.log("Update available:", info.version);
    if (!isCheckingMultiRepo) {
      const currentVer = app.getVersion();
      const targetVer = info.version;
      const releases = await buildReleasesList(
        currentVer,
        targetVer,
        info.releaseNotes,
        info.releaseDate,
        info.releaseName,
      );

      notifyWindows("update-available", {
        version: targetVer,
        currentVersion: currentVer,
        releaseDate: info.releaseDate,
        releaseNotes: info.releaseNotes,
        releases,
      });
    }
  });

  autoUpdater.on("update-not-available", (info) => {
    console.log("No update available. Current version is up-to-date.");
    if (!isCheckingMultiRepo) {
      notifyWindows("update-not-available", {
        version: info.version,
        currentVersion: app.getVersion(),
      });
    }
  });

  autoUpdater.on("download-progress", (progress) => {
    notifyWindows("update-download-progress", {
      percent: Math.round(progress.percent),
      bytesPerSecond: progress.bytesPerSecond,
      transferred: progress.transferred,
      total: progress.total,
    });
  });

  autoUpdater.on("update-downloaded", (info) => {
    console.log("Update downloaded:", info.version);
    notifyWindows("update-downloaded", {
      version: info.version,
      currentVersion: app.getVersion(),
    });
  });

  autoUpdater.on("error", (error) => {
    console.error("Auto-updater error:", error.message);
    if (!isCheckingMultiRepo) {
      notifyWindows("update-error", {
        message: error.message,
      });
    }
  });

  // Verifica atualizações 5 segundos após iniciar
  setTimeout(() => {
    checkForUpdatesMultiRepo().catch((err: Error) => {
      console.log("Check for updates failed:", err.message);
    });
  }, 5000);
}

async function downloadManualInstaller(target: PendingManualUpdate): Promise<boolean> {
  const tempDir = path.join(app.getPath("temp"), "LouvorJA-Update");
  if (!fs.existsSync(tempDir)) {
    fs.mkdirSync(tempDir, { recursive: true });
  }
  const destPath = path.join(tempDir, target.assetName);

  const response = await net.fetch(target.downloadUrl, {
    redirect: "follow",
    headers: { "User-Agent": "LouvorJA-App" },
  });

  if (!response.ok || !response.body) {
    throw new Error(`HTTP ${response.status} ao baixar instalador ${target.assetName}`);
  }

  const headerLength = Number(response.headers.get("content-length")) || 0;
  const totalBytes = headerLength || target.totalSize || 0;
  let transferred = 0;
  let lastReportTime = 0;
  let lastBytes = 0;

  const fileStream = fs.createWriteStream(destPath);
  const reader = response.body.getReader();

  try {
    let reading = true;
    while (reading) {
      const { done, value } = await reader.read();
      if (done) {
        reading = false;
        break;
      }
      if (value) {
        await new Promise<void>((resolve, reject) => {
          const ok = fileStream.write(Buffer.from(value), (err) => {
            if (err) reject(err);
          });
          if (ok) resolve();
          else fileStream.once("drain", resolve);
        });

        transferred += value.byteLength;
        const now = Date.now();
        if (now - lastReportTime >= 150) {
          const elapsedSec = Math.max((now - (lastReportTime || now - 150)) / 1000, 0.1);
          const bytesPerSecond = Math.round((transferred - lastBytes) / elapsedSec);
          const percent = totalBytes > 0 ? Math.min(99, Math.round((transferred / totalBytes) * 100)) : 0;
          notifyWindows("update-download-progress", {
            percent,
            bytesPerSecond,
            transferred,
            total: totalBytes,
          });
          lastReportTime = now;
          lastBytes = transferred;
        }
      }
    }

    await new Promise<void>((resolve, reject) => {
      fileStream.end((err?: Error | null) => {
        if (err) reject(err);
        else resolve();
      });
    });

    notifyWindows("update-download-progress", {
      percent: 100,
      bytesPerSecond: 0,
      transferred,
      total: totalBytes || transferred,
    });

    target.downloadedPath = destPath;
    notifyWindows("update-downloaded", {
      version: target.version,
      currentVersion: app.getVersion(),
      requiresManualInstall: true,
      installerName: target.assetName,
      installerPath: destPath,
    });

    return true;
  } catch (err) {
    try {
      fileStream.destroy();
      if (fs.existsSync(destPath)) fs.unlinkSync(destPath);
    } catch {
      // ignora erro ao limpar parcial
    }
    throw err;
  }
}

export function registerUpdaterHandlers() {
  ipcMain.handle("check-for-updates", async () => {
    try {
      const result = await checkForUpdatesMultiRepo();
      return result;
    } catch (error: unknown) {
      console.error("Check for updates error:", (error as Error).message);
      throw error;
    }
  });

  ipcMain.handle("download-update", async () => {
    try {
      if (pendingManualUpdate) {
        return await downloadManualInstaller(pendingManualUpdate);
      }

      if (!app.isPackaged) {
        console.log("[Updater] Modo dev: simulando download de atualização para teste de UI...");
        for (let p = 15; p <= 100; p += 20) {
          await new Promise((r) => setTimeout(r, 400));
          notifyWindows("update-download-progress", {
            percent: Math.min(p, 100),
            bytesPerSecond: 2.5 * 1024 * 1024,
            transferred: (Math.min(p, 100) / 100) * 50000000,
            total: 50000000,
          });
        }
        notifyWindows("update-downloaded", {
          version: "dev-update",
          currentVersion: app.getVersion(),
        });
        return true;
      }
      await autoUpdater.downloadUpdate();
      return true;
    } catch (error: unknown) {
      const msg = (error as Error).message;
      console.error("Download update error:", msg);
      notifyWindows("update-error", { message: msg });
      return false;
    }
  });

  ipcMain.handle("quit-and-install", async () => {
    (global as unknown as Record<string, boolean>).isQuitting = true;

    if (pendingManualUpdate?.downloadedPath && fs.existsSync(pendingManualUpdate.downloadedPath)) {
      const installerPath = pendingManualUpdate.downloadedPath;
      console.log("[Updater] Abrindo instalador manual da nova versão:", installerPath);

      if (process.platform === "linux" && installerPath.toLowerCase().endsWith(".appimage")) {
        try {
          fs.chmodSync(installerPath, 0o755);
        } catch {
          // ignora
        }
      }

      const openError = await shell.openPath(installerPath);
      if (openError) {
        console.warn("[Updater] shell.openPath retornou aviso, exibindo na pasta:", openError);
        shell.showItemInFolder(installerPath);
      }

      setTimeout(() => {
        app.quit();
      }, 600);
      return;
    }

    if (!app.isPackaged) {
      console.log("[Updater] Modo dev: quit-and-install acionado.");
      return;
    }
    autoUpdater.quitAndInstall(true, true);
  });

  ipcMain.handle("get-app-releases", async (_event, fromVersion?: string, toVersion?: string) => {
    try {
      const current = fromVersion || app.getVersion();
      return await fetchReleasesFromGitHub(current, toVersion);
    } catch (err: unknown) {
      console.error("[Updater] Erro ao buscar releases:", (err as Error).message);
      return [];
    }
  });

  ipcMain.handle("get-app-version", () => {
    return app.getVersion();
  });
}

