import { Request, Response } from 'express';
import { spawn } from 'child_process';
import { Duplex } from 'stream';
import { AdbExtended } from './adb';
import { ControlCenter } from './services/ControlCenter';

// patch(redroid): 裝置列表卡片縮圖 GET /thumb/<udid>.jpg
// adbkit screencap(PNG) → /usr/bin/ffmpeg 縮成寬 360 的 JPEG，全程 pipe 不落地。
// 每個 udid 快取最後一張：10 秒內重用；同 udid 同時只跑一次；失敗回舊圖（X-Thumb-Stale: 1）。

const FFMPEG_BIN = process.env.WS_SCRCPY_FFMPEG || '/usr/bin/ffmpeg';
const THUMB_WIDTH = 360;
const FRESH_MS = 60_000; // 首頁只載一次；60 秒內多人/重新整理共用同一張
const TIMEOUT_MS = 8_000;
const MAX_BYTES = 4 * 1024 * 1024;

type CacheEntry = { data: Buffer; time: number };

export class ThumbnailHandler {
    private static cache: Map<string, CacheEntry> = new Map();
    private static inFlight: Map<string, Promise<Buffer>> = new Map();

    // 白名單：只接受 tracker 已知的 udid
    private static isKnown(udid: string): boolean {
        if (!ControlCenter.hasInstance()) {
            return false;
        }
        return !!ControlCenter.getInstance().getDevice(udid);
    }

    private static isConnected(udid: string): boolean {
        const device = ControlCenter.getInstance().getDevice(udid);
        return !!device && device.isConnected();
    }

    private static capture(udid: string): Promise<Buffer> {
        return new Promise<Buffer>((resolve, reject) => {
            let done = false;
            let source: Duplex | undefined;
            const ffmpeg = spawn(
                FFMPEG_BIN,
                [
                    '-hide_banner',
                    '-loglevel',
                    'error',
                    '-f',
                    'image2pipe',
                    '-c:v',
                    'png',
                    '-i',
                    'pipe:0',
                    '-vf',
                    `scale=${THUMB_WIDTH}:-2`,
                    '-q:v',
                    '5',
                    '-frames:v',
                    '1',
                    '-f',
                    'image2',
                    '-c:v',
                    'mjpeg',
                    'pipe:1',
                ],
                { stdio: ['pipe', 'pipe', 'pipe'] },
            );
            const chunks: Buffer[] = [];
            let size = 0;
            let stderr = '';
            const finish = (error?: Error, data?: Buffer): void => {
                if (done) {
                    return;
                }
                done = true;
                clearTimeout(timer);
                if (source) {
                    source.unpipe(ffmpeg.stdin);
                    source.destroy();
                }
                if (ffmpeg.exitCode === null && !ffmpeg.killed) {
                    ffmpeg.kill('SIGKILL');
                }
                if (error) {
                    reject(error);
                } else {
                    resolve(data as Buffer);
                }
            };
            const timer = setTimeout(() => {
                finish(new Error(`timeout after ${TIMEOUT_MS}ms`));
            }, TIMEOUT_MS);

            ffmpeg.on('error', (error) => finish(error));
            ffmpeg.stdin.on('error', () => {
                // EPIPE when ffmpeg exits early; the exit handler reports the real reason
            });
            ffmpeg.stderr.on('data', (chunk: Buffer) => {
                if (stderr.length < 2000) {
                    stderr += chunk.toString();
                }
            });
            ffmpeg.stdout.on('data', (chunk: Buffer) => {
                size += chunk.length;
                if (size > MAX_BYTES) {
                    finish(new Error('thumbnail too large'));
                    return;
                }
                chunks.push(chunk);
            });
            ffmpeg.on('close', (code) => {
                if (code === 0 && size > 0) {
                    finish(undefined, Buffer.concat(chunks));
                } else {
                    finish(new Error(`ffmpeg exited with ${code}: ${stderr.trim()}`));
                }
            });

            AdbExtended.createClient()
                .screencap(udid)
                .then((stream: Duplex) => {
                    source = stream;
                    if (done) {
                        stream.destroy();
                        return;
                    }
                    stream.on('error', (error: Error) => finish(error));
                    stream.pipe(ffmpeg.stdin);
                })
                .catch((error: Error) => finish(error));
        });
    }

    private static getFresh(udid: string): Promise<Buffer> {
        let pending = this.inFlight.get(udid);
        if (!pending) {
            pending = this.capture(udid)
                .then((data) => {
                    this.cache.set(udid, { data, time: Date.now() });
                    return data;
                })
                .finally(() => {
                    this.inFlight.delete(udid);
                });
            this.inFlight.set(udid, pending);
        }
        return pending;
    }

    private static send(res: Response, data: Buffer, stale: boolean): void {
        res.setHeader('Content-Type', 'image/jpeg');
        res.setHeader('Cache-Control', 'private, no-cache');
        res.setHeader('Content-Length', data.length.toString());
        if (stale) {
            res.setHeader('X-Thumb-Stale', '1');
        }
        res.end(data);
    }

    private static notFound(res: Response): void {
        res.setHeader('Cache-Control', 'private, no-cache');
        res.status(404).type('text/plain').end('Not found');
    }

    public static handle = (req: Request, res: Response): void => {
        // express 已對 :file 做 decodeURIComponent（127.0.0.1%3A5555.jpg → 127.0.0.1:5555.jpg）
        const file = typeof req.params.file === 'string' ? req.params.file : '';
        if (!file.endsWith('.jpg')) {
            ThumbnailHandler.notFound(res);
            return;
        }
        const udid = file.slice(0, -'.jpg'.length);
        if (!udid || !ThumbnailHandler.isKnown(udid)) {
            ThumbnailHandler.notFound(res);
            return;
        }
        const cached = ThumbnailHandler.cache.get(udid);
        if (cached && Date.now() - cached.time < FRESH_MS) {
            ThumbnailHandler.send(res, cached.data, false);
            return;
        }
        if (!ThumbnailHandler.isConnected(udid)) {
            if (cached) {
                ThumbnailHandler.send(res, cached.data, true);
            } else {
                ThumbnailHandler.notFound(res);
            }
            return;
        }
        ThumbnailHandler.getFresh(udid)
            .then((data) => {
                ThumbnailHandler.send(res, data, false);
            })
            .catch((error: Error) => {
                console.error(`[thumb] ${udid}: ${error.message}`);
                const last = ThumbnailHandler.cache.get(udid);
                if (last) {
                    ThumbnailHandler.send(res, last.data, true);
                } else {
                    ThumbnailHandler.notFound(res);
                }
            });
    };
}
