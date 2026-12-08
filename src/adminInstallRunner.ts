// Install runner: runs a stdio backend's installCommands on the gateway host
// and streams the output to the admin's browser over the admin SSE channel.
// Opt-in (PATCHBAY_ENABLE_INSTALL_RUNNER); adminApi.ts mounts the route only
// when that toggle is on, at the same point in the admin route order as before.
//
// Moved out of sse.ts. No module-level state: the admin SSE connections map
// is owned by adminApi.ts and only read here.
import type { Express, RequestHandler } from 'express';
import type { ServerResponse } from 'node:http';
import { access, mkdir } from 'fs/promises';
import path from 'path';
import { spawn } from 'child_process';
import { loadConfig, isStdioConfig } from './config.js';
import { logger } from './logger.js';

// A server key names a directory under the tools folder, so it must not be able to
// climb out of it. Same shape the admin UI already generates for new entries.
const SERVER_KEY_RE = /^[a-zA-Z0-9_-]{1,64}$/;

// Package managers and fetchers an install step is allowed to invoke. Anything
// else (sh, bash, curl piped to a shell, ...) is refused -- see the spawn call
// in the install route for why the shell is gone entirely.
const INSTALL_COMMAND_ALLOWLIST = new Set([
    'npm', 'npx', 'pnpm', 'yarn', 'bun', 'bunx',
    'pip', 'pip3', 'python', 'python3', 'uv', 'uvx', 'poetry',
    'git', 'go', 'cargo', 'make',
]);

/**
 * Split a command string into argv the way a shell would, honouring single and
 * double quotes and backslash escapes, without handing the string to a shell.
 * Metacharacters (&& | > ; $) carry no special meaning here -- they end up as
 * literal argument text, which the allowlist above then refuses.
 */
function tokenizeCommand(command: string): string[] {
    const tokens: string[] = [];
    let current = '';
    let quote: '"' | "'" | null = null;
    let started = false;

    for (let i = 0; i < command.length; i++) {
        const ch = command[i];
        if (ch === '\\' && quote !== "'" && i + 1 < command.length) {
            current += command[++i];
            started = true;
        } else if (quote) {
            if (ch === quote) quote = null;
            else current += ch;
        } else if (ch === '"' || ch === "'") {
            quote = ch;
            started = true;
        } else if (/\s/.test(ch)) {
            if (started) { tokens.push(current); current = ''; started = false; }
        } else {
            current += ch;
            started = true;
        }
    }
    if (started) tokens.push(current);
    return tokens;
}

/**
 * Mount POST /admin/server/install/:serverKey.
 *
 * @param isAuthenticated  the admin-session guard (httpAuth.ts)
 * @param adminSseConnections  live admin SSE streams (one per open tab) by Express session id (owned by adminApi.ts)
 */
export function registerInstallRunnerRoute(app: Express, isAuthenticated: RequestHandler, adminSseConnections: Map<string, Set<ServerResponse>>): void {
    app.post('/admin/server/install/:serverKey', isAuthenticated, async (req, res) => {
        const serverKey = req.params.serverKey;
        const adminSessionId = req.session.id; // Get current admin's session ID
        const clientId = req.ip || `admin-${Date.now()}`; // For logging

        // serverKey is joined into an install path below; reject anything that
        // could traverse out of the tools directory before doing any work.
        if (!SERVER_KEY_RE.test(serverKey)) {
            logger.warn(`[${clientId}] Rejected install for malformed server key: '${serverKey}'`);
            return res.status(400).json({ success: false, error: 'Invalid server key.' });
        }

        logger.log(`[${clientId}] Admin request: POST /admin/server/install/${serverKey} for session ${adminSessionId}`);
        logger.warn(`[${clientId}] SECURITY WARNING: Attempting to execute installation commands for server '${serverKey}'.`);

        // Immediately respond to the HTTP request
        res.json({ success: true, message: `Installation process for '${serverKey}' started. Check for live updates.` });

        // Run the installation process asynchronously
        (async () => {
            // Helper function to send SSE events to every open tab of this admin's
            // login. Looked up per event: a tab opened or closed mid-install is
            // picked up or skipped.
            const sendAdminSseEvent = (event: string, data: any) => {
                const streams = [...(adminSseConnections.get(adminSessionId) ?? [])].filter(r => !r.writableEnded);
                if (streams.length > 0) {
                    // Ensure data is stringified to handle objects and special characters
                    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
                    for (const adminRes of streams) {
                        try {
                            adminRes.write(frame);
                        } catch (e) {
                            logger.error(`[${clientId}] Failed to send admin SSE event ${event} for session ${adminSessionId}:`, e);
                        }
                    }
                } else if (adminSessionId) { // Log warning only if we expected a connection
                     logger.warn(`[${clientId}] No active admin SSE connection found for session ${adminSessionId} to send event ${event}.`);
                }
            };

            try {
                const config = await loadConfig();
                const serverConfig = config.mcpServers[serverKey];

                if (!serverConfig) {
                    logger.error(`Server configuration not found for key: ${serverKey}`);
                    sendAdminSseEvent('install_error', { serverKey, error: `Server configuration not found for key: ${serverKey}` });
                    return;
                }
                if (!isStdioConfig(serverConfig)) {
                    logger.error(`Installation commands only supported for stdio servers.`);
                    sendAdminSseEvent('install_error', { serverKey, error: `Installation commands only supported for stdio servers.` });
                    return;
                }

                const { installDirectory, installCommands } = serverConfig;
                let absoluteInstallDir: string; // This is the directory for the server itself, e.g., /tools/my-server

                if (installDirectory) { // 1. From mcp_server.json
                    absoluteInstallDir = path.resolve(installDirectory); // path.resolve handles both absolute and relative (to cwd)
                    logger.log(`Using 'installDirectory' from config: ${absoluteInstallDir}`);
                    sendAdminSseEvent('install_info', { serverKey, message: `Using 'installDirectory' from config: ${absoluteInstallDir}` });
                } else if (process.env.TOOLS_FOLDER && process.env.TOOLS_FOLDER.trim() !== '') { // 2. From TOOLS_FOLDER env var
                    absoluteInstallDir = path.resolve(process.env.TOOLS_FOLDER.trim(), serverKey);
                    logger.log(`Using 'TOOLS_FOLDER' env var ('${process.env.TOOLS_FOLDER.trim()}'). Target server directory: ${absoluteInstallDir}`);
                    sendAdminSseEvent('install_info', { serverKey, message: `Using 'TOOLS_FOLDER' env var ('${process.env.TOOLS_FOLDER.trim()}'). Target server directory: ${absoluteInstallDir}` });
                } else { // 3. Default to a 'tools' subfolder in the project's current working directory
                    absoluteInstallDir = path.resolve(process.cwd(), 'tools', serverKey);
                    logger.log(`No 'installDirectory' in config or 'TOOLS_FOLDER' env var. Defaulting to project's 'tools' subfolder. Target server directory: ${absoluteInstallDir}`);
                    sendAdminSseEvent('install_info', { serverKey, message: `No 'installDirectory' in config or 'TOOLS_FOLDER' env var. Defaulting to project's 'tools' subfolder. Target server directory: ${absoluteInstallDir}` });
                }
                
                // Commands should be executed in the parent directory of the server's specific folder
                const executionCwd = path.dirname(absoluteInstallDir); 
                logger.log(`[${clientId}] Target server installation directory for ${serverKey}: ${absoluteInstallDir}`);
                logger.log(`[${clientId}] Execution CWD for install commands of ${serverKey}: ${executionCwd}`);
                sendAdminSseEvent('install_info', { serverKey, message: `Install commands will be executed in: ${executionCwd}` });

                // Ensure executionCwd (parent directory for installation) exists
                try {
                    await mkdir(executionCwd, { recursive: true });
                    sendAdminSseEvent('install_info', { serverKey, message: `Ensured execution directory exists: ${executionCwd}` });
                } catch (mkdirError: any) {
                    logger.error(`Failed to create execution directory '${executionCwd}': ${mkdirError.message}`);
                    sendAdminSseEvent('install_error', { serverKey, error: `Failed to create execution directory '${executionCwd}': ${mkdirError.message}` });
                    throw mkdirError;
                }

                // 1. Check if the specific server directory (absoluteInstallDir) already exists
                try {
                    await access(absoluteInstallDir);
                    logger.log(`Target server directory '${absoluteInstallDir}' already exists. Installation skipped.`);
                    sendAdminSseEvent('install_info', { serverKey, message: `Target server directory '${absoluteInstallDir}' already exists. Installation skipped.` });
                    sendAdminSseEvent('install_complete', { serverKey, code: 0, message: "Already installed." });
                    return; // Stop if already installed
                } catch (error: any) {
                    if (error.code !== 'ENOENT') {
                         logger.error(`Error checking target server directory '${absoluteInstallDir}': ${error.message}`);
                         sendAdminSseEvent('install_error', { serverKey, error: `Error checking target server directory '${absoluteInstallDir}': ${error.message}` });
                         throw error; // Rethrow unexpected errors
                    }
                    logger.log(`Target server directory '${absoluteInstallDir}' does not exist. Proceeding with installation commands...`);
                    sendAdminSseEvent('install_info', { serverKey, message: `Target server directory '${absoluteInstallDir}' does not exist. Proceeding with installation commands...` });
                }

                // 2. Execute install commands using spawn for live output
                const commandsToRun = installCommands && Array.isArray(installCommands) ? installCommands : [];
                if (commandsToRun.length > 0) {
                    logger.log(`Executing ${commandsToRun.length} installation command(s) in ${executionCwd}...`);
                    sendAdminSseEvent('install_info', { serverKey, message: `Executing ${commandsToRun.length} installation command(s) in ${executionCwd}...` });
                    for (const command of commandsToRun) {
                        logger.log(`Executing: ${command}`);
                        sendAdminSseEvent('install_info', { serverKey, message: `Executing: ${command}` });

                        const [cmd, ...args] = tokenizeCommand(command);
                        if (!cmd) {
                            const errorMsg = `Command "${command}" could not be parsed.`;
                            sendAdminSseEvent('install_error', { serverKey, error: errorMsg, command });
                            throw new Error(errorMsg);
                        }
                        if (!INSTALL_COMMAND_ALLOWLIST.has(path.basename(cmd).toLowerCase())) {
                            const errorMsg = `Command "${cmd}" is not an allowed install command. Allowed: ${[...INSTALL_COMMAND_ALLOWLIST].sort().join(', ')}.`;
                            sendAdminSseEvent('install_error', { serverKey, error: errorMsg, command });
                            throw new Error(errorMsg);
                        }

                        const child = spawn(cmd, args, {
                            // No shell: the command string comes from admin-editable
                            // config, and with a shell every install entry is an
                            // arbitrary-command primitive reachable by anything that
                            // can forge one admin request. Dropping the shell also
                            // means no &&, |, or > in install commands -- verified
                            // unused: installCommands is empty on both gateways.
                            shell: false,
                            cwd: executionCwd, // Execute in the calculated parent directory
                            stdio: ['ignore', 'pipe', 'pipe']
                        });

                        // Output goes live to the admin's browser only. The journal
                        // gets line counts: install output can carry tokens or
                        // registry credentials, and the journal keeps them.
                        let stdoutLines = 0, stderrLines = 0;
                        const countLines = (text: string) => text.split('\n').filter(l => l.trim() !== '').length;
                        child.stdout.on('data', (data) => {
                            const output = data.toString();
                            stdoutLines += countLines(output);
                            sendAdminSseEvent('install_stdout', { serverKey, output });
                        });
                        child.stderr.on('data', (data) => {
                            const output = data.toString();
                            stderrLines += countLines(output);
                            sendAdminSseEvent('install_stderr', { serverKey, output });
                        });

                        // Wait for command completion
                        const exitCode = await new Promise<number | null>((resolve, reject) => {
                            child.on('close', resolve); 
                            child.on('error', (err) => { 
                                 logger.error(`[${clientId}] Failed to start command "${command}":`, err);
                                 reject(err);
                            });
                        });

                        logger.log(`[${clientId}] Install command for ${serverKey} exited with code ${exitCode} (${stdoutLines} stdout line(s), ${stderrLines} stderr line(s); output shown only in the admin UI).`);
                        if (exitCode !== 0) {
                            const errorMsg = `Command "${command}" failed with exit code ${exitCode}.`;
                            sendAdminSseEvent('install_error', { serverKey, error: errorMsg, command, exitCode });
                            throw new Error(errorMsg); 
                        }
                        logger.log(`Command "${command}" completed successfully.`);
                        sendAdminSseEvent('install_info', { serverKey, message: `Command "${command}" completed successfully.` });
                    }
                    logger.log(`All installation commands executed successfully.`);
                    sendAdminSseEvent('install_info', { serverKey, message: `All installation commands executed successfully.` });
                } else {
                    logger.log(`No installation commands provided.`);
                    sendAdminSseEvent('install_info', { serverKey, message: `No installation commands provided.` });
                }

                // 3. After commands, ensure the target server directory (absoluteInstallDir) itself exists.
                // This is important if installCommands were supposed to create it (e.g., git clone serverKey).
                try {
                    await access(absoluteInstallDir);
                    logger.log(`Confirmed target server directory exists: ${absoluteInstallDir}`);
                    sendAdminSseEvent('install_info', { serverKey, message: `Confirmed target server directory exists: ${absoluteInstallDir}` });
                } catch (error: any) {
                     if (error.code === 'ENOENT') { // If it still doesn't exist (e.g. no commands, or commands didn't create it)
                        logger.log(`Target server directory ${absoluteInstallDir} not found after commands. If commands were expected to create it, check them. Creating directory now.`);
                        sendAdminSseEvent('install_info', { serverKey, message: `Target server directory ${absoluteInstallDir} not found after commands. If commands were expected to create it, check them. Creating directory now.` });
                        await mkdir(absoluteInstallDir, { recursive: true }); // Create it as a fallback.
                        logger.log(`Successfully created target server directory ${absoluteInstallDir}.`);
                        sendAdminSseEvent('install_info', { serverKey, message: `Successfully created target server directory ${absoluteInstallDir}.` });
                     } else { // Other access error
                        logger.error(`Error after commands, verifying/creating directory '${absoluteInstallDir}': ${error.message}`);
                        sendAdminSseEvent('install_error', { serverKey, error: `Error after commands, verifying/creating directory '${absoluteInstallDir}': ${error.message}` });
                        throw error;
                     }
                }

                // 4. Send final success event
                sendAdminSseEvent('install_complete', { serverKey, code: 0, message: "Installation process completed successfully." });

            } catch (error: any) {
                logger.error(`[${clientId}] Error during server installation process for '${serverKey}':`, error);
                if (!error.message?.includes('failed with exit code') && 
                    !error.message?.includes('Failed to create execution directory') &&
                    !error.message?.includes('Failed to create installation directory') &&
                    !error.message?.includes('Error checking target server directory') &&
                    !error.message?.includes('Error after commands, verifying/creating directory')) {
                     sendAdminSseEvent('install_error', { serverKey, error: `Installation failed: ${error.message}` });
                }
            }
        })(); // Immediately invoke the async function
    });
}
