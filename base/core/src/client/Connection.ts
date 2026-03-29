import { Client, type Room } from "@colyseus/sdk";
import type { GameState } from "../shared/GameState";
import { Logger } from "../shared/utils";

const logger = new Logger("Connection");
const ROOM_NAME = "game";

export class Connection {
    public connected = false;
    public connecting = false;
    private serverUrl: string;
    private roomOptions?: Record<string, unknown>;
    private _room: Room<GameState> | null = null;

    public constructor(serverUrl: string, roomOptions?: Record<string, unknown>) {
        this.serverUrl = serverUrl;
        this.roomOptions = roomOptions;
    }

    public get room() {
        return this._room;
    }

    public async connect() {
        if (this.connecting || this.connected) {
            return;
        }

        this.connecting = true;
        try {
            const client = new Client(this.serverUrl);
            const room = await client.joinOrCreate<GameState>(ROOM_NAME, this.roomOptions);
            // SDK default minUptime is 5000ms: any disconnect in the first 5s skips
            // reconnection and fires onLeave immediately — combined with reload() below
            // that produced a constant reload loop in dev (HMR, flaky WS, etc.).
            room.reconnection.minUptime = 0;
            room.reconnection.maxRetries = 24;
            room.onLeave((code, reason) => {
                this.connected = false;
                this.connecting = false;
                logger.warn(
                    `Room left (code=${code}${reason ? `, reason=${reason}` : ""}) — reloading. ` +
                        `If this only happens on huge maps, suspect main-thread jank or server load killing the WebSocket, not a GPU "crash".`,
                );
                window.location.reload();
            });

            this.connected = true;
            this._room = room;
        }
        catch (error) {
            throw error;
        }
        finally {
            this.connecting = false;
        }
    }
}
