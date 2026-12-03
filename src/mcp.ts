import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import {logger} from "./utils/logging.js";

export function initJunieMcpConfig(gitlabApiUrl: string, gitlabToken: string, projectId: number) {
    logger.info(`Initializing MCP config...`);
    const config = {
        mcpServers: {
            gitlab: {
                command: "mcp-gitlab",
                args: [],
                env: {
                    GITLAB_PERSONAL_ACCESS_TOKEN: gitlabToken,
                    GITLAB_API_URL: gitlabApiUrl,
                    GITLAB_PERMISSION_MODE: "modify",
                    GITLAB_TOOLSETS: "core,pipelines",
                    GITLAB_ALLOWED_PROJECT_IDS: `${projectId}`,
                    GITLAB_DISABLE_VERSION_CHECK: "true",
                }
            }
        }
    }
    const configJson = JSON.stringify(config, null, 2);

    const configPath = path.join(os.homedir(), '.junie', 'mcp', 'mcp.json');
    const configDir = path.dirname(configPath);

    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(configPath, configJson, 'utf8');
    logger.info(`MCP config created at ${configPath}`);
}