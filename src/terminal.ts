import os from 'os';
import { Request, Response, Router } from 'express';
import { ServerResponse } from 'node:http'; // For SSE Response type hint
import crypto from 'crypto'; // Import crypto for UUID generation
// node-pty is a native addon and an optional dependency: an install without a
// C++ toolchain (typically `npx patchbay-gateway`) skips it, and then only the
// admin terminal is unavailable; the gateway itself runs normally.
// The build must pass without it too, so its types are written here (only what
// this file and sse.ts use) and tsc doesn't get to see the import's name.
interface IPty {
    readonly pid: number;
    onData(listener: (data: string) => void): unknown;
    onExit(listener: (e: { exitCode: number, signal?: number }) => void): unknown;
    write(data: string): void;
    resize(cols: number, rows: number): void;
    kill(signal?: string): void;
}
interface NodePty {
    spawn(file: string, args: string[], options: { name?: string, cols?: number, rows?: number, cwd?: string, env?: { [key: string]: string } }): IPty;
}
const NODE_PTY: string = 'node-pty';
let pty: NodePty | null = null;
try {
    const mod: any = await import(NODE_PTY);
    pty = mod.default ?? mod;
} catch {
    console.warn('[Terminal] node-pty is not installed; the admin terminal is disabled.');
}

// Export interface for use in sse.ts shutdown
export interface ActiveTerminal {
    ptyProcess: IPty;
    id: string;
    lastActivity: number; // Timestamp for potential cleanup
    initialOutputBuffer?: string[]; // Buffer for initial output before SSE connects
}

// Store active terminals, keyed by a unique ID
// Export Map for use in sse.ts shutdown
export const activeTerminals = new Map<string, ActiveTerminal>();
export const TERMINAL_OUTPUT_SSE_CONNECTIONS = new Map<string, ServerResponse>(); // Separate map for SSE connections

// Determine shell based on OS
const shell = os.platform() === 'win32' ? 'powershell.exe' : 'bash';
const PTY_PROCESS_TIMEOUT_MS = 1000 * 60 * 60; // 1 hour inactivity timeout
const MAX_BUFFER_LENGTH = 200; // Max number of lines/chunks to buffer

// --- PTY Management Functions ---

/**
 * Build the environment handed to a terminal PTY, with this gateway's own
 * secrets removed.
 *
 * The admin terminal is a shell as the service user, with whatever sudo the
 * install grants it, so this is not a privilege boundary -- with sudo an admin
 * can read the service EnvironmentFile directly. What it
 * does remove is the *casual* exposure: every `env` dump, every subprocess
 * spawned from the terminal, and every screen-share of this tab would
 * otherwise show ADMIN_PASSWORD, SESSION_SECRET and, more importantly, the
 * ALLOWED_TOKENS / ALLOWED_KEYS that authenticate every MCP client on the
 * fleet. Those are far more valuable than shell access to one container.
 */
export function buildTerminalEnv(source: NodeJS.ProcessEnv = process.env): { [key: string]: string } {
    // Ends in a secret-ish word (SESSION_SECRET, ADMIN_PASSWORD, GITHUB_TOKEN...).
    // Deliberately anchored at the end so path-style vars survive: SSH_PUBLIC_KEY_PATH
    // is a filename, not a credential, and the terminal is more useful with it.
    const SECRET_SUFFIX = /(^|_)(SECRET|SECRETS|PASSWORD|PASSWD|PASS|TOKEN|TOKENS|APIKEY|KEY|KEYS|CREDENTIALS)$/i;
    // Whole namespaces that only ever hold gateway auth material.
    const SECRET_PREFIX = /^(ADMIN_|ALLOWED_|SESSION_)/i;

    const env: { [key: string]: string } = {};
    for (const [key, value] of Object.entries(source)) {
        if (value === undefined) continue;
        if (SECRET_SUFFIX.test(key) || SECRET_PREFIX.test(key)) continue;
        env[key] = value;
    }
    return env;
}

function startPtyProcess(): ActiveTerminal {
    const termId = crypto.randomUUID();
    if (!pty) throw new Error("node-pty is not installed");
    const ptyProcess = pty.spawn(shell, [], {
        name: 'xterm-color',
        cols: 80, // Default size
        rows: 30,
        cwd: process.env.HOME || process.cwd(),
        env: buildTerminalEnv()
    });

    const terminal: ActiveTerminal = {
        ptyProcess,
        id: termId,
        lastActivity: Date.now(),
        initialOutputBuffer: [] // Initialize buffer
    };

    activeTerminals.set(termId, terminal);
    console.log(`[Terminal] PTY process created with ID: ${termId}, PID: ${ptyProcess.pid}`);

    ptyProcess.onData((data: string) => {
        terminal.lastActivity = Date.now(); 
        const sseRes = TERMINAL_OUTPUT_SSE_CONNECTIONS.get(termId);

        if (sseRes && !sseRes.writableEnded) {
            // If SSE is connected, first flush any buffered output
            if (terminal.initialOutputBuffer && terminal.initialOutputBuffer.length > 0) {
                console.log(`[Terminal ${termId}] Flushing ${terminal.initialOutputBuffer.length} buffered items to SSE.`);
                terminal.initialOutputBuffer.forEach(bufferedData => {
                    try {
                        sseRes.write(`event: output\ndata: ${JSON.stringify(bufferedData)}\n\n`);
                    } catch (e) {
                        console.error(`[Terminal ${termId}] Error writing buffered data to SSE stream:`, e);
                    }
                });
                terminal.initialOutputBuffer = []; // Clear buffer
            }
            // Then send the current data
            try {
                sseRes.write(`event: output\ndata: ${JSON.stringify(data)}\n\n`);
            } catch (e) {
                console.error(`[Terminal ${termId}] Error writing live data to SSE stream:`, e);
            }
        } else if (terminal.initialOutputBuffer) { 
            // SSE not yet connected or has closed, buffer the data
            terminal.initialOutputBuffer.push(data);
            if (terminal.initialOutputBuffer.length > MAX_BUFFER_LENGTH) {
                terminal.initialOutputBuffer.shift(); // Keep buffer from growing indefinitely
            }
        }
    });

    ptyProcess.onExit(({ exitCode, signal }: { exitCode: number, signal?: number }) => {
        console.log(`[Terminal ${termId}] PTY process exited with code ${exitCode}, signal ${signal}`);
        const sseRes = TERMINAL_OUTPUT_SSE_CONNECTIONS.get(termId);
        if (sseRes && !sseRes.writableEnded) {
            try {
                sseRes.write(`event: exit\ndata: ${JSON.stringify({ exitCode, signal })}\n\n`);
                sseRes.end(); 
            } catch (e) {
                 console.error(`[Terminal ${termId}] Error writing exit event to SSE stream:`, e);
            }
        }
        TERMINAL_OUTPUT_SSE_CONNECTIONS.delete(termId); 
        activeTerminals.delete(termId); 
        console.log(`[Terminal ${termId}] Cleaned up terminal and SSE connection.`);
    });

    return terminal;
}

function writeToPty(termId: string, data: string): boolean {
    const terminal = activeTerminals.get(termId);
    if (terminal) {
        terminal.ptyProcess.write(data);
        terminal.lastActivity = Date.now();
        return true;
    }
    return false;
}

function resizePty(termId: string, cols: number, rows: number): boolean {
    const terminal = activeTerminals.get(termId);
    if (terminal) {
        try {
             const safeCols = Math.max(1, Math.floor(cols));
             const safeRows = Math.max(1, Math.floor(rows));
             terminal.ptyProcess.resize(safeCols, safeRows);
             terminal.lastActivity = Date.now();
             console.log(`[Terminal ${termId}] Resized to ${safeCols}x${safeRows}`);
             return true;
        } catch (e) {
             console.error(`[Terminal ${termId}] Error resizing PTY:`, e);
             return false;
        }
    }
    return false;
}

function killPty(termId: string): boolean {
    const terminal = activeTerminals.get(termId);
    if (terminal) {
        console.log(`[Terminal ${termId}] Killing PTY process (PID: ${terminal.ptyProcess.pid})`);
        terminal.ptyProcess.kill(); 
        return true;
    }
    return false;
}

setInterval(() => {
    const now = Date.now();
    activeTerminals.forEach((terminal, termId) => {
        if (now - terminal.lastActivity > PTY_PROCESS_TIMEOUT_MS) {
            console.log(`[Terminal ${termId}] PTY process timed out due to inactivity. Killing.`);
            killPty(termId);
        }
    });
}, 1000 * 60 * 5); 

export const terminalRouter = Router();

terminalRouter.post('/start', (req, res) => {
    if (!pty) {
        return res.status(503).json({ error: 'The admin terminal needs node-pty, which is not installed on this gateway (it needs a C++ toolchain to build).' });
    }
    try {
        const terminal = startPtyProcess();
        res.status(200).json({ termId: terminal.id });
    } catch (e) {
        console.error("[Terminal] Error starting PTY process:", e);
        res.status(500).json({ error: 'Failed to start terminal session.' });
    }
});

terminalRouter.post('/:termId/input', (req, res) => {
    const termId = req.params.termId;
    const input = req.body?.input; 

    if (typeof input !== 'string') {
        return res.status(400).json({ error: 'Invalid input data. Expecting { "input": "string" }.' });
    }

    if (writeToPty(termId, input)) {
        res.status(200).send(); 
    } else {
        res.status(404).json({ error: `Terminal session not found: ${termId}` });
    }
});

terminalRouter.post('/:termId/resize', (req, res) => {
    const termId = req.params.termId;
    const { cols, rows } = req.body;

    if (typeof cols !== 'number' || typeof rows !== 'number' || cols <= 0 || rows <= 0) {
        return res.status(400).json({ error: 'Invalid size data. Expecting { "cols": number, "rows": number }.' });
    }

    if (resizePty(termId, Math.floor(cols), Math.floor(rows))) {
        res.status(200).send(); 
    } else {
        res.status(404).json({ error: `Terminal session not found: ${termId}` });
    }
});

terminalRouter.delete('/:termId', (req, res) => {
    const termId = req.params.termId;
    if (killPty(termId)) {
        res.status(200).json({ message: `Terminal session ${termId} killed.` });
    } else {
        res.status(404).json({ error: `Terminal session not found: ${termId}` });
    }
});

terminalRouter.get('/:termId/output', (req, res) => {
    const termId = req.params.termId;
    const terminal = activeTerminals.get(termId);

    if (!terminal) {
        return res.status(404).json({ error: `Terminal session not found: ${termId}` });
    }

    if (TERMINAL_OUTPUT_SSE_CONNECTIONS.has(termId)) {
         console.warn(`[Terminal ${termId}] Attempted to establish duplicate SSE output stream.`);
         const oldRes = TERMINAL_OUTPUT_SSE_CONNECTIONS.get(termId);
         try { oldRes?.end(); } catch(e){} 
         TERMINAL_OUTPUT_SSE_CONNECTIONS.delete(termId);
         console.log(`[Terminal ${termId}] Closed existing SSE output stream to allow new connection.`);
    }

    console.log(`[Terminal ${termId}] SSE output stream connection received.`);
    res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
    });

    res.write(`event: connected\ndata: ${JSON.stringify({ message: `Connected to terminal ${termId} output` })}\n\n`);
    
    TERMINAL_OUTPUT_SSE_CONNECTIONS.set(termId, res);

    // Flush initial buffer if it exists and has content
    if (terminal.initialOutputBuffer && terminal.initialOutputBuffer.length > 0) {
        console.log(`[Terminal ${termId}] Flushing initial output buffer (${terminal.initialOutputBuffer.length} items) to new SSE connection.`);
        terminal.initialOutputBuffer.forEach(bufferedData => {
            try {
                if (!res.writableEnded) {
                    res.write(`event: output\ndata: ${JSON.stringify(bufferedData)}\n\n`);
                }
            } catch (e) {
                console.error(`[Terminal ${termId}] Error writing initial buffered data to SSE stream:`, e);
            }
        });
        terminal.initialOutputBuffer = []; // Clear buffer after flushing
    }


    req.on('close', () => {
        console.log(`[Terminal ${termId}] SSE output stream connection closed by client.`);
        TERMINAL_OUTPUT_SSE_CONNECTIONS.delete(termId);
    });
});

terminalRouter.get('/list', (req, res) => {
    const terms = Array.from(activeTerminals.keys()).map(id => {
        const term = activeTerminals.get(id);
        return {
            id,
            pid: term?.ptyProcess.pid,
            lastActivity: term?.lastActivity,
            bufferSize: term?.initialOutputBuffer?.length || 0
        };
    });
    res.json({ terminals: terms });
});
