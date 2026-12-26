export declare function api(path: string, init?: RequestInit): Promise<any>;
export declare function saveTargetApp(targetApp: string): void;
export declare function saveLocale(locale: string): Promise<any>;
export declare function parseAgentCommand(raw: string): { command: string; args: string[] };
export declare function formatAgentCommand(settings: { command: string; args?: string[] }): string;
export declare function loadSettings(): Promise<void>;
export declare function saveSettings(): void;
