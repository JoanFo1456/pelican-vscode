// A compact description of the client API, curated from the panel's routes/api-client.php.
// Paths are relative to /api/client; {server} is a server uuid.

export interface Operation {
    method: 'GET' | 'POST' | 'PUT' | 'DELETE';
    path: string;
    summary: string;
    query?: string;
    body?: string;
}

const s = '/servers/{server}';

const op = (method: Operation['method'], path: string, summary: string, body?: string, query?: string): Operation => ({
    method,
    path,
    summary,
    ...(body && { body }),
    ...(query && { query }),
});

export const OPERATIONS: Operation[] = [
    op('GET', '/', 'List servers you can access', undefined, 'page, per_page, type=admin-all for administrators'),
    op('GET', '/permissions', 'List all subuser permission names'),
    op('GET', '/account', 'Your account details'),
    op('GET', '/account/activity', 'Account activity log'),
    op('GET', s, 'Server details, limits, allocations'),
    op('GET', `${s}/resources`, 'Server power state, CPU, memory, disk usage'),
    op('GET', `${s}/activity`, 'Server activity log'),
    op('POST', `${s}/command`, 'Send a console command to the running game server', '{command}'),
    op('POST', `${s}/power`, 'Power: start, stop, restart, kill', '{signal}'),
    op('GET', `${s}/files/list`, 'List files in a folder', undefined, 'directory'),
    op('GET', `${s}/files/contents`, 'Read a text file (or pelican.readFile)', undefined, 'file'),
    op('POST', `${s}/files/write`, 'Write a file, overwriting (or pelican.writeFile)', 'raw text', 'file'),
    op('PUT', `${s}/files/rename`, 'Rename or move files', '{root, files:[{from,to}]}'),
    op('POST', `${s}/files/copy`, 'Duplicate a file', '{location}'),
    op('POST', `${s}/files/compress`, 'Create an archive', '{root, files:[name], name?, extension?}'),
    op('POST', `${s}/files/decompress`, 'Extract an archive in place, overwriting', '{root, file}'),
    op('POST', `${s}/files/delete`, 'Delete files or folders permanently', '{root, files:[name]}'),
    op('POST', `${s}/files/create-folder`, 'Create a folder', '{root, name}'),
    op('POST', `${s}/files/chmod`, 'Change file permissions', '{root, files:[{file,mode}]}'),
    op('POST', `${s}/files/pull`, 'Make the node download a URL into a folder', '{url, directory?, filename?}'),
    op('GET', `${s}/databases`, 'List databases', undefined, 'include=password'),
    op('POST', `${s}/databases`, 'Create a database', '{database, remote}'),
    op('POST', `${s}/databases/{database}/rotate-password`, 'New database password'),
    op('DELETE', `${s}/databases/{database}`, 'Delete a database'),
    op('GET', `${s}/schedules`, 'List scheduled tasks'),
    op('POST', `${s}/schedules`, 'Create a schedule', '{name, minute, hour, day_of_month, month, day_of_week, is_active, only_when_online}'),
    op('GET', `${s}/schedules/{schedule}`, 'View a schedule and its tasks'),
    op('POST', `${s}/schedules/{schedule}`, 'Update a schedule', 'as for create'),
    op('POST', `${s}/schedules/{schedule}/execute`, 'Run a schedule now'),
    op('DELETE', `${s}/schedules/{schedule}`, 'Delete a schedule'),
    op('POST', `${s}/schedules/{schedule}/tasks`, 'Add a schedule task', '{action: command|power|backup|delete_files, payload, time_offset}'),
    op('POST', `${s}/schedules/{schedule}/tasks/{task}`, 'Update a schedule task', 'as for create'),
    op('DELETE', `${s}/schedules/{schedule}/tasks/{task}`, 'Delete a schedule task'),
    op('GET', `${s}/network/allocations`, 'List ports and addresses'),
    op('POST', `${s}/network/allocations`, 'Add an allocation'),
    op('POST', `${s}/network/allocations/{allocation}`, 'Edit allocation notes', '{notes}'),
    op('POST', `${s}/network/allocations/{allocation}/primary`, 'Make an allocation primary'),
    op('DELETE', `${s}/network/allocations/{allocation}`, 'Remove an allocation'),
    op('GET', `${s}/users`, 'List subusers'),
    op('POST', `${s}/users`, 'Invite a subuser', '{email, permissions:[]}'),
    op('GET', `${s}/users/{user}`, 'View a subuser'),
    op('POST', `${s}/users/{user}`, 'Change subuser permissions', '{permissions:[]}'),
    op('DELETE', `${s}/users/{user}`, 'Remove a subuser'),
    op('GET', `${s}/backups`, 'List backups'),
    op('POST', `${s}/backups`, 'Create a backup', '{name?, ignored?, is_locked?}'),
    op('GET', `${s}/backups/{backup}`, 'View a backup'),
    op('PUT', `${s}/backups/{backup}/rename`, 'Rename a backup', '{name}'),
    op('POST', `${s}/backups/{backup}/lock`, 'Lock or unlock a backup'),
    op('POST', `${s}/backups/{backup}/restore`, 'Restore a backup, overwriting files', '{truncate}'),
    op('DELETE', `${s}/backups/{backup}`, 'Delete a backup'),
    op('GET', `${s}/startup`, 'Startup command and variables'),
    op('PUT', `${s}/startup/variable`, 'Set a startup variable', '{key, value}'),
    op('POST', `${s}/settings/rename`, 'Rename the server', '{name}'),
    op('POST', `${s}/settings/description`, 'Set the server description', '{description}'),
    op('POST', `${s}/settings/reinstall`, 'Reinstall the server (can destroy data)'),
    op('PUT', `${s}/settings/docker-image`, 'Change the docker image', '{docker_image}'),
];

/** Operations matching words of the query, best first. */
export function searchOperations(query: string, limit = 20): Operation[] {
    const words = query.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    if (words.length === 0) {
        return OPERATIONS.slice(0, limit);
    }
    return OPERATIONS.map((operation) => {
        const text = `${operation.method} ${operation.path} ${operation.summary}`.toLowerCase();
        return { operation, score: words.filter((w) => text.includes(w.replace(/s$/, ''))).length };
    })
        .filter((r) => r.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit)
        .map((r) => r.operation);
}
