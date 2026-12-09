<?php
/**
 * Minimal self-hosted npm registry.
 *
 * Supported endpoints:
 *   GET  /                                   HTML list of hosted packages
 *   GET  /-/web/<name>[/<version>]           HTML page of a package (latest by default)
 *   GET  /-/ping                             health check
 *   GET  /-/whoami                           name of the token owner (auth)
 *   GET  /<name>                             package metadata ("packument")
 *   GET  /<name>/<version|tag>               metadata of a single version
 *   GET  /<name>/-/<file>.tgz                tarball
 *   PUT  /<name>                             publish a new version (auth)
 *   GET  /-/package/<name>/dist-tags         list dist-tags
 *   PUT  /-/package/<name>/dist-tags/<tag>   set a dist-tag (auth)
 *   DELETE /-/package/<name>/dist-tags/<tag> remove a dist-tag (auth)
 *
 * Only the packages whose name starts with LOCAL_PREFIX ("tolokoban.") live
 * here: a missing one is a 404, never looked up elsewhere, so nobody can
 * substitute a package of the same name published on npmjs.org. Requests for
 * any other package are redirected to the upstream registry (reads) or
 * refused (writes).
 */

declare(strict_types=1);

// Shared hosts rarely give access to the PHP error log: write it next to
// this file instead (the .htaccess keeps it unreachable from the web).
ini_set('log_errors', '1');
ini_set('display_errors', '0');
ini_set('error_log', __DIR__ . '/php-errors.log');

const STORAGE = __DIR__ . '/storage';
const LOCAL_PREFIX = 'tolokoban.';
const NAME_RE = '/^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/';
const FILE_RE = '/^[A-Za-z0-9][A-Za-z0-9._~+-]*\.tgz$/';
const VERSION_RE = '/^[0-9A-Za-z][0-9A-Za-z.+-]*$/';
const JSON_FLAGS = JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE;

final class HttpError extends Exception
{
    public function __construct(public readonly int $status, string $message)
    {
        parent::__construct($message);
    }
}

try {
    $config = loadConfig();
    route($config);
} catch (HttpError $e) {
    sendJson($e->status, ['error' => $e->getMessage()]);
} catch (Throwable $e) {
    error_log('[npm registry] ' . $e);
    sendJson(500, ['error' => 'Internal server error']);
}

/* ------------------------------------------------------------------------ */
/* Routing                                                                   */
/* ------------------------------------------------------------------------ */

function route(array $config): void
{
    $method = $_SERVER['REQUEST_METHOD'] ?? 'GET';
    if ($method === 'HEAD') $method = 'GET';
    $path = requestPath();

    if ($path === '') {
        expectMethod($method, 'GET');
        homePage($config);
        return;
    }

    if (str_starts_with($path, '-/')) {
        $rest = substr($path, 2);
        if ($rest === 'ping') {
            sendJson(200, new stdClass());
            return;
        }
        if ($rest === 'whoami') {
            expectMethod($method, 'GET');
            sendJson(200, ['username' => requireAuth()]);
            return;
        }
        if (str_starts_with($rest, 'web/')) {
            expectMethod($method, 'GET');
            $target = substr($rest, 4);
            $version = null;
            if (!preg_match(NAME_RE, $target)) {
                $slash = strrpos($target, '/');
                if ($slash === false) throw new HttpError(400, 'Invalid package name');
                $version = substr($target, $slash + 1);
                $target = substr($target, 0, $slash);
            }
            packagePage(packageName($target), $version);
            return;
        }
        if (preg_match('#^package/(.+)/dist-tags(?:/([^/]+))?$#', $rest, $m)) {
            $name = packageName($m[1]);
            if (!isLocal($name)) {
                forwardUpstream($config, $method, $name, '-/package/', '/dist-tags' . (isset($m[2]) ? "/$m[2]" : ''));
                return;
            }
            distTags($config, $method, $name, $m[2] ?? null);
            return;
        }
        throw new HttpError(404, 'Not found');
    }

    // Tarball: <name>/-/<file>
    $pos = strpos($path, '/-/');
    if ($pos !== false) {
        $name = packageName(substr($path, 0, $pos));
        $file = substr($path, $pos + 3);
        if (!isLocal($name)) {
            forwardUpstream($config, $method, $name, '', "/-/$file");
            return;
        }
        expectMethod($method, 'GET');
        serveTarball($name, $file);
        return;
    }

    if (preg_match(NAME_RE, $path)) {
        if (!isLocal($path)) {
            forwardUpstream($config, $method, $path);
            return;
        }
        if ($method === 'PUT') {
            publish($config, $path);
            return;
        }
        expectMethod($method, 'GET');
        servePackument($config, $path);
        return;
    }

    // <name>/<version or tag>
    $slash = strrpos($path, '/');
    if ($slash !== false) {
        $name = packageName(substr($path, 0, $slash));
        $version = substr($path, $slash + 1);
        if (!isLocal($name)) {
            forwardUpstream($config, $method, $name, '', "/$version");
            return;
        }
        expectMethod($method, 'GET');
        serveVersion($name, $version);
        return;
    }

    throw new HttpError(404, 'Not found');
}

/**
 * Path of the request, relative to the folder of this script, URL-decoded
 * (so "@scope%2fname" becomes "@scope/name"), without leading/trailing "/".
 */
function requestPath(): string
{
    $uri = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH) ?: '/';
    $base = rtrim(str_replace('\\', '/', dirname($_SERVER['SCRIPT_NAME'] ?? '/')), '/');
    if ($base !== '' && str_starts_with($uri, $base . '/')) {
        $uri = substr($uri, strlen($base));
    }
    if ($uri === '/index.php') $uri = '/';
    return trim(rawurldecode($uri), '/');
}

function expectMethod(string $method, string $expected): void
{
    if ($method !== $expected) throw new HttpError(405, "Method $method not allowed here");
}

/** Packages whose name starts with LOCAL_PREFIX are hosted here. */
function isLocal(string $name): bool
{
    return str_starts_with($name, LOCAL_PREFIX);
}

/**
 * A request about a package that is not hosted here: redirect the reads to
 * the upstream registry, refuse the writes.
 * The URL is "<upstream>/<prefix><name><suffix>".
 */
function forwardUpstream(array $config, string $method, string $name, string $prefix = '', string $suffix = ''): void
{
    if ($method !== 'GET') {
        throw new HttpError(403, 'Only the packages named "' . LOCAL_PREFIX . '*" can be published here');
    }
    $upstream = $config['upstream'];
    if (!$upstream) throw new HttpError(404, "Package $name not found");
    $encode = fn(string $part) => implode('/', array_map('rawurlencode', explode('/', $part)));
    $encodedName = str_replace('%40', '@', rawurlencode($name));
    header('Location: ' . rtrim($upstream, '/') . '/' . $encode($prefix) . $encodedName . $encode($suffix), true, 302);
}

function packageName(string $name): string
{
    if (!preg_match(NAME_RE, $name)) throw new HttpError(400, 'Invalid package name');
    return $name;
}

/* ------------------------------------------------------------------------ */
/* Read endpoints                                                            */
/* ------------------------------------------------------------------------ */

function servePackument(array $config, string $name): void
{
    $pk = readPackument($name) ?? throw new HttpError(404, "Package $name not found");
    header('Cache-Control: no-cache');
    sendJson(200, $pk);
}

function serveVersion(string $name, string $versionOrTag): void
{
    $pk = readPackument($name) ?? throw new HttpError(404, "Package $name not found");
    $version = $pk->{'dist-tags'}->{$versionOrTag} ?? $versionOrTag;
    $manifest = $pk->versions->{$version}
        ?? throw new HttpError(404, "Version $versionOrTag of $name not found");
    sendJson(200, $manifest);
}

function serveTarball(string $name, string $file): void
{
    if (!preg_match(FILE_RE, $file)) throw new HttpError(400, 'Invalid file name');
    $path = packageDir($name) . '/' . $file;
    if (!is_file($path)) throw new HttpError(404, 'Tarball not found');
    http_response_code(200);
    header('Content-Type: application/octet-stream');
    header('Content-Length: ' . filesize($path));
    header('Cache-Control: public, max-age=31536000, immutable');
    readfile($path);
}

function homePage(array $config): void
{
    $rows = '';
    foreach (listPackages() as $name) {
        $pk = readPackument($name);
        if ($pk === null) continue;
        $latest = $pk->{'dist-tags'}->latest ?? '?';
        $desc = $pk->description ?? '';
        $rows .= sprintf(
            "<tr><td><a href=\"%s\" title=\"%s\"><code>%s</code></a></td><td>%s</td><td>%s</td></tr>\n",
            h(pageUrl($name)), h($name), h(isLocal($name) ? substr($name, strlen(LOCAL_PREFIX)) : $name),
            h((string)$latest), h((string)$desc)
        );
    }
    if ($rows === '') $rows = '<tr><td colspan="3"><em>No package yet.</em></td></tr>';
    $url = h(baseUrl($config));
    http_response_code(200);
    header('Content-Type: text/html; charset=utf-8');
    echo <<<HTML
<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>npm registry</title>
<style>
body { font-family: system-ui, sans-serif; max-width: 60rem; margin: 2rem auto; padding: 0 1rem; }
table { border-collapse: collapse; width: 100%; }
td, th { text-align: left; padding: .3rem .6rem; border-bottom: 1px solid #ccc; }
</style>
</head>
<body>
<h1>npm registry</h1>
<p>Registry URL: <code>{$url}/</code></p>
<table>
<thead><tr><th>Package</th><th>Latest</th><th>Description</th></tr></thead>
<tbody>
{$rows}
</tbody>
</table>
</body>
</html>
HTML;
}

/**
 * HTML page of one version of a package: the versions on the left, the
 * details (source link, dependencies, README) on the right.
 * The README is rendered client-side (marked + DOMPurify); without
 * JavaScript, its raw Markdown stays visible.
 */
function packagePage(string $name, ?string $versionOrTag): void
{
    $pk = (isLocal($name) ? readPackument($name) : null)
        ?? throw new HttpError(404, "Package $name not found");
    $tags = get_object_vars($pk->{'dist-tags'} ?? new stdClass());
    $version = $versionOrTag === null
        ? (string)($tags['latest'] ?? '')
        : (string)($tags[$versionOrTag] ?? $versionOrTag);
    $manifest = $pk->versions->{$version} ?? null;
    if (!$manifest instanceof stdClass) {
        throw new HttpError(404, "Version " . ($versionOrTag ?? 'latest') . " of $name not found");
    }

    // Versions, newest first, with their dist-tags.
    $versions = array_keys(get_object_vars($pk->versions));
    usort($versions, fn($a, $b) => version_compare((string)$b, (string)$a));
    $tagsOf = [];
    foreach ($tags as $tag => $v) $tagsOf[(string)$v][] = (string)$tag;
    $items = '';
    foreach ($versions as $v) {
        $v = (string)$v;
        $label = h($v);
        if (isset($tagsOf[$v])) $label .= ' <small>' . h(implode(', ', $tagsOf[$v])) . '</small>';
        $items .= $v === $version
            ? "<li><b>$label</b></li>\n"
            : '<li><a href="' . h(pageUrl($name, $v)) . "\">$label</a></li>\n";
    }

    $source = sourceUrl($manifest->repository ?? $pk->repository ?? null)
        ?? (is_string($manifest->homepage ?? $pk->homepage ?? null) ? ($manifest->homepage ?? $pk->homepage) : null);
    $sourceHtml = $source !== null && preg_match('#^https?://#i', $source)
        ? '<p>Sources: <a href="' . h($source) . '">' . h($source) . '</a></p>'
        : '<p><em>No link to the sources.</em></p>';

    $description = is_string($manifest->description ?? null)
        ? '<p>' . h($manifest->description) . '</p>' : '';

    $sections = '';
    $types = [
        'dependencies' => 'Dependencies',
        'devDependencies' => 'Dev dependencies',
        'peerDependencies' => 'Peer dependencies',
        'optionalDependencies' => 'Optional dependencies',
        'bundleDependencies' => 'Bundled dependencies',
    ];
    foreach ($types as $key => $title) {
        $deps = $manifest->{$key} ?? null;
        if ($key === 'bundleDependencies') $deps ??= $manifest->bundledDependencies ?? null;
        if (is_array($deps)) $deps = array_fill_keys(array_map('strval', $deps), '');
        elseif ($deps instanceof stdClass) $deps = get_object_vars($deps);
        else continue;
        if (count($deps) === 0) continue;
        ksort($deps);
        $rows = '';
        foreach ($deps as $dep => $range) {
            $dep = (string)$dep;
            $depHtml = '<code>' . h($dep) . '</code>';
            if (isLocal($dep)) $depHtml = '<a href="' . h(pageUrl($dep)) . "\">$depHtml</a>";
            $rows .= "<tr><td>$depHtml</td><td><code>" . h(is_string($range) ? $range : '') . "</code></td></tr>\n";
        }
        $sections .= '<details><summary>' . h($title) . ' (' . count($deps) . ")</summary>\n<table>\n$rows</table>\n</details>\n";
    }
    if ($sections === '') $sections = "<p><em>No dependencies.</em></p>\n";

    // npm writes this text when the package has no README.
    $clean = fn($text) => is_string($text) && trim($text) !== '' && $text !== 'ERROR: No README data found!' ? $text : '';
    // Old manifests may lack it: the top-level README is the one of the last publication.
    $readme = $clean($manifest->readme ?? null)
        ?: (($tags['latest'] ?? null) === $version ? $clean($pk->readme ?? null) : '');
    $readmeHtml = trim($readme) === ''
        ? '<p><em>No README.</em></p>'
        : '<pre id="readme-raw">' . h($readme) . '</pre>';

    $home = h(pageUrl(null));
    $title = h("$name@$version");
    $nameHtml = h($name);
    $versionHtml = h($version);
    http_response_code(200);
    header('Content-Type: text/html; charset=utf-8');
    echo <<<HTML
<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{$title}</title>
<style>
body { font-family: system-ui, sans-serif; max-width: 75rem; margin: 2rem auto; padding: 0 1rem; }
.layout { display: grid; grid-template-columns: auto 1fr; gap: 2rem; align-items: start; }
nav { position: sticky; top: 1rem; max-height: calc(100vh - 2rem); overflow-y: auto; border-right: 1px solid #ccc; padding-right: 1.5rem; }
nav ul { list-style: none; margin: 0; padding: 0; }
nav li { padding: .15rem 0; white-space: nowrap; }
nav small { color: #666; }
main { min-width: 0; }
h1 { margin-top: 0; }
table { border-collapse: collapse; }
td, th { text-align: left; padding: .2rem .6rem; border-bottom: 1px solid #ccc; }
pre { overflow-x: auto; background: #f4f4f4; padding: .6rem; }
details { margin: .4rem 0; }
summary { cursor: pointer; font-weight: bold; }
details table { margin: .4rem 0 .4rem 1rem; }
#readme { border-top: 1px solid #ccc; margin-top: 2rem; }
#readme img { max-width: 100%; }
footer { margin-top: 2rem; padding-top: 1rem; border-top: 1px solid #ccc; }
</style>
</head>
<body>
<div class="layout">
<nav>
<h3>Versions</h3>
<ul>
{$items}</ul>
</nav>
<main>
<h1>{$nameHtml}</h1>
<h2>{$versionHtml}</h2>
{$description}
{$sourceHtml}
{$sections}
<div id="readme">
{$readmeHtml}
</div>
</main>
</div>
<footer><a href="{$home}">&larr; Back to the list of packages</a></footer>
<script src="https://cdn.jsdelivr.net/npm/marked@15.0.12/marked.min.js" integrity="sha384-948ahk4ZmxYVYOc+rxN1H2gM1EJ2Duhp7uHtZ4WSLkV4Vtx5MUqnV+l7u9B+jFv+" crossorigin="anonymous"></script>
<script src="https://cdn.jsdelivr.net/npm/dompurify@3.2.6/dist/purify.min.js" integrity="sha384-JEyTNhjM6R1ElGoJns4U2Ln4ofPcqzSsynQkmEc/KGy6336qAZl70tDLufbkla+3" crossorigin="anonymous"></script>
<script>
(function () {
    var raw = document.getElementById('readme-raw');
    if (!raw || !window.marked || !window.DOMPurify) return;
    var div = document.createElement('div');
    div.innerHTML = DOMPurify.sanitize(marked.parse(raw.textContent));
    raw.replaceWith(div);
})();
</script>
</body>
</html>
HTML;
}

/**
 * URL of the package page (of a given version), or of the home page when
 * $name is null. Relative to the host, so it works on any domain.
 */
function pageUrl(?string $name, ?string $version = null): string
{
    $base = rtrim(str_replace('\\', '/', dirname($_SERVER['SCRIPT_NAME'] ?? '/')), '/');
    if ($name === null) return "$base/";
    $url = "$base/-/web/" . str_replace('%40', '@', implode('/', array_map('rawurlencode', explode('/', $name))));
    return $version === null ? $url : $url . '/' . rawurlencode($version);
}

/**
 * Browsable URL of the "repository" field of a package.json:
 * "git+https://host/x.git", "git@github.com:u/r.git", "github:u/r", "u/r"…
 */
function sourceUrl(mixed $repository): ?string
{
    $url = $repository instanceof stdClass ? ($repository->url ?? null) : $repository;
    if (!is_string($url) || $url === '') return null;
    $hosts = ['github' => 'https://github.com/', 'gitlab' => 'https://gitlab.com/', 'bitbucket' => 'https://bitbucket.org/'];
    if (preg_match('#^(github|gitlab|bitbucket):(.+)$#', $url, $m)) $url = $hosts[$m[1]] . $m[2];
    elseif (preg_match('#^[\w.-]+/[\w.-]+$#', $url)) $url = $hosts['github'] . $url;
    elseif (preg_match('#^(?:ssh://)?git@([^:/]+)[:/](.+)$#', $url, $m)) $url = "https://$m[1]/$m[2]";
    $url = preg_replace('#^git\+#', '', $url);
    $url = preg_replace('#^git://#', 'https://', $url);
    $url = preg_replace('#\.git$#', '', $url);
    if ($repository instanceof stdClass && is_string($repository->directory ?? null) && str_contains($url, 'github.com')) {
        $url .= '/tree/HEAD/' . ltrim($repository->directory, '/');
    }
    return $url;
}

/* ------------------------------------------------------------------------ */
/* Write endpoints                                                           */
/* ------------------------------------------------------------------------ */

function publish(array $config, string $name): void
{
    requireAuth();
    $body = json_decode((string)file_get_contents('php://input'));
    if (!$body instanceof stdClass) throw new HttpError(400, 'Invalid JSON body');
    if (($body->name ?? null) !== $name) throw new HttpError(400, 'Package name does not match the URL');

    $versions = get_object_vars($body->versions ?? new stdClass());
    $attachments = get_object_vars($body->_attachments ?? new stdClass());
    if (count($versions) !== 1 || count($attachments) !== 1) {
        throw new HttpError(400, 'Only the publication of one new version is supported');
    }
    $version = (string)array_key_first($versions);
    $manifest = $versions[$version];
    if (!preg_match(VERSION_RE, $version) || !$manifest instanceof stdClass) {
        throw new HttpError(400, 'Invalid version');
    }

    $attKey = (string)array_key_first($attachments);
    $file = basename(str_replace('\\', '/', $attKey));
    if (!preg_match(FILE_RE, $file)) throw new HttpError(400, 'Invalid tarball name');
    $data = base64_decode((string)($attachments[$attKey]->data ?? ''), true);
    if ($data === false || $data === '') throw new HttpError(400, 'Invalid tarball data');
    checkIntegrity($manifest, $data);

    $lock = lockPackage($name);
    try {
        $pk = readPackument($name) ?? (object)[
            '_id' => $name,
            'name' => $name,
            'dist-tags' => new stdClass(),
            'versions' => new stdClass(),
            'time' => new stdClass(),
        ];
        if (isset($pk->versions->{$version})) {
            throw new HttpError(403, "Cannot publish over the previously published version $version");
        }

        $dir = packageDir($name);
        if (!is_dir($dir) && !mkdir($dir, 0775, true) && !is_dir($dir)) {
            throw new RuntimeException("Unable to create $dir");
        }
        writeAtomic("$dir/$file", $data);

        $manifest->dist ??= new stdClass();
        $manifest->dist->tarball = baseUrl($config) . "/$name/-/$file";
        $pk->versions->{$version} = $manifest;

        foreach (get_object_vars($body->{'dist-tags'} ?? new stdClass()) as $tag => $v) {
            $pk->{'dist-tags'}->{$tag} = $v;
        }
        $pk->{'dist-tags'}->latest ??= $version;

        $now = gmdate('Y-m-d\TH:i:s.000\Z');
        $pk->time->created ??= $now;
        $pk->time->modified = $now;
        $pk->time->{$version} = $now;

        foreach (['description', 'readme', 'license', 'homepage', 'repository', 'keywords', 'author'] as $key) {
            if (isset($body->{$key})) $pk->{$key} = $body->{$key};
            elseif (isset($manifest->{$key})) $pk->{$key} = $manifest->{$key};
        }

        writePackument($name, $pk);
    } finally {
        flock($lock, LOCK_UN);
        fclose($lock);
    }
    sendJson(201, ['ok' => true, 'id' => $name, 'version' => $version]);
}

function checkIntegrity(stdClass $manifest, string $data): void
{
    $shasum = $manifest->dist->shasum ?? null;
    if (is_string($shasum) && !hash_equals(strtolower($shasum), sha1($data))) {
        throw new HttpError(400, 'Tarball shasum mismatch');
    }
    $integrity = $manifest->dist->integrity ?? null;
    if (is_string($integrity) && str_starts_with($integrity, 'sha512-')) {
        $expected = 'sha512-' . base64_encode(hash('sha512', $data, true));
        if (!hash_equals($integrity, $expected)) throw new HttpError(400, 'Tarball integrity mismatch');
    }
}

function distTags(array $config, string $method, string $name, ?string $tag): void
{
    if ($method === 'GET' && $tag === null) {
        $pk = readPackument($name) ?? throw new HttpError(404, "Package $name not found");
        sendJson(200, $pk->{'dist-tags'});
        return;
    }
    if ($tag === null || ($method !== 'PUT' && $method !== 'DELETE')) {
        throw new HttpError(405, "Method $method not allowed here");
    }
    requireAuth();
    $lock = lockPackage($name);
    try {
        $pk = readPackument($name) ?? throw new HttpError(404, "Package $name not found");
        if ($method === 'PUT') {
            $version = json_decode((string)file_get_contents('php://input'));
            if (!is_string($version) || !isset($pk->versions->{$version})) {
                throw new HttpError(400, 'Unknown version');
            }
            $pk->{'dist-tags'}->{$tag} = $version;
        } else {
            if ($tag === 'latest') throw new HttpError(400, 'The "latest" tag cannot be removed');
            unset($pk->{'dist-tags'}->{$tag});
        }
        $pk->time->modified = gmdate('Y-m-d\TH:i:s.000\Z');
        writePackument($name, $pk);
    } finally {
        flock($lock, LOCK_UN);
        fclose($lock);
    }
    sendJson(200, ['ok' => true]);
}

/* ------------------------------------------------------------------------ */
/* Authentication                                                            */
/* ------------------------------------------------------------------------ */

/**
 * Returns the name of the token (usually the machine it was created on),
 * or throws. Tokens are stored in tokens.json, managed by `npm run token`:
 *   { "<name>": { "hash": "<sha256 of the token>", "created": "<ISO date>" } }
 */
function requireAuth(): string
{
    $header = $_SERVER['HTTP_AUTHORIZATION'] ?? $_SERVER['REDIRECT_HTTP_AUTHORIZATION'] ?? '';
    if ($header === '' && function_exists('getallheaders')) {
        foreach (getallheaders() as $key => $value) {
            if (strtolower((string)$key) === 'authorization') $header = (string)$value;
        }
    }
    if (!preg_match('/^Bearer\s+(\S+)$/i', $header, $m)) {
        header('WWW-Authenticate: Bearer');
        throw new HttpError(401, 'Authentication required');
    }
    $hash = hash('sha256', $m[1]);
    $file = __DIR__ . '/tokens.json';
    $tokens = is_file($file) ? json_decode((string)file_get_contents($file), true) : [];
    foreach (is_array($tokens) ? $tokens : [] as $name => $token) {
        $tokenHash = $token['hash'] ?? null;
        if (is_string($tokenHash) && hash_equals(strtolower($tokenHash), $hash)) return (string)$name;
    }
    throw new HttpError(403, 'Invalid token');
}

/* ------------------------------------------------------------------------ */
/* Storage                                                                   */
/* ------------------------------------------------------------------------ */

function packageDir(string $name): string
{
    return STORAGE . '/' . $name;
}

function readPackument(string $name): ?stdClass
{
    $file = packageDir($name) . '/packument.json';
    if (!is_file($file)) return null;
    $pk = json_decode((string)file_get_contents($file));
    if (!$pk instanceof stdClass) throw new RuntimeException("Corrupted $file");
    return $pk;
}

function writePackument(string $name, stdClass $pk): void
{
    writeAtomic(packageDir($name) . '/packument.json', json_encode($pk, JSON_FLAGS | JSON_THROW_ON_ERROR));
}

function writeAtomic(string $file, string $content): void
{
    $tmp = $file . '.tmp-' . bin2hex(random_bytes(4));
    if (file_put_contents($tmp, $content) === false || !rename($tmp, $file)) {
        @unlink($tmp);
        throw new RuntimeException("Unable to write $file");
    }
}

/** @return resource */
function lockPackage(string $name)
{
    ensureStorage();
    $lock = fopen(STORAGE . '/.lock-' . md5($name), 'c');
    if ($lock === false || !flock($lock, LOCK_EX)) throw new RuntimeException('Unable to lock package');
    return $lock;
}

function ensureStorage(): void
{
    if (!is_dir(STORAGE) && !mkdir(STORAGE, 0775, true) && !is_dir(STORAGE)) {
        throw new RuntimeException('Unable to create the storage folder');
    }
    // Defense in depth: the root .htaccess already routes everything here.
    $htaccess = STORAGE . '/.htaccess';
    if (!is_file($htaccess)) file_put_contents($htaccess, "Require all denied\n");
}

/** @return string[] */
function listPackages(): array
{
    $files = array_merge(
        glob(STORAGE . '/*/packument.json') ?: [],
        glob(STORAGE . '/@*/*/packument.json') ?: []
    );
    $names = array_map(fn($f) => substr(dirname($f), strlen(STORAGE) + 1), $files);
    sort($names);
    return $names;
}

/* ------------------------------------------------------------------------ */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------ */

function loadConfig(): array
{
    $file = __DIR__ . '/config.php';
    $config = is_file($file) ? require $file : [];
    if (!is_array($config)) throw new RuntimeException('config.php must return an array');
    return $config + [
        'baseUrl' => null,
        'upstream' => 'https://registry.npmjs.org',
    ];
}

function baseUrl(array $config): string
{
    if (is_string($config['baseUrl']) && $config['baseUrl'] !== '') return rtrim($config['baseUrl'], '/');
    $https = ($_SERVER['HTTPS'] ?? '') !== '' && $_SERVER['HTTPS'] !== 'off';
    $base = rtrim(str_replace('\\', '/', dirname($_SERVER['SCRIPT_NAME'] ?? '/')), '/');
    return ($https ? 'https' : 'http') . '://' . ($_SERVER['HTTP_HOST'] ?? 'localhost') . $base;
}

function sendJson(int $status, mixed $data): void
{
    http_response_code($status);
    header('Content-Type: application/json; charset=utf-8');
    echo json_encode($data, JSON_FLAGS);
}

function h(string $text): string
{
    return htmlspecialchars($text, ENT_QUOTES, 'UTF-8');
}
