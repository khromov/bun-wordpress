import { afterAll, beforeAll, expect, test } from "bun:test";
import { createInterpreter } from "bun-php";
import { tcpReachable } from "../src/net";
import { DB_DRIVER, MYSQL, WP_DIR, WP_VFS } from "../src/paths";
import { runtimeOptions } from "../src/php";

const TABLE = "bun_socket_probe";

/** These need the container from docker-compose.yml; skip rather than fail without it. */
const available = await tcpReachable(MYSQL.host, MYSQL.port);
const withMysql = test.skipIf(!available);

if (!available) {
  console.log(`  (mysql not reachable — skipping; run \`docker compose up -d\`)`);
}

/** Run one PHP snippet on a fresh interpreter with the socket shim. */
async function php(code: string, mount = false): Promise<string> {
  const interpreter = createInterpreter(runtimeOptions());
  if (mount) await interpreter.mount(WP_DIR, WP_VFS);
  const { stdout, stderr, exitCode } = await interpreter.cli(["php", "-r", code]);
  if (exitCode !== 0) throw new Error(`PHP exited ${exitCode}: ${stderr}\n${stdout}`);
  return stdout;
}

/** Opens the connection wpdb would, as $c. */
const CONNECT = `
  mysqli_report(MYSQLI_REPORT_OFF);
  $c = mysqli_connect("${MYSQL.host}", "${MYSQL.user}", "${MYSQL.password}", "${MYSQL.database}", ${MYSQL.port});
  if (!$c) { echo "CONNECT ERROR: ", mysqli_connect_error(); exit(1); }
  mysqli_set_charset($c, "utf8mb4");
`;

beforeAll(async () => {
  if (!available) return;
  // Mirrors the shapes WordPress's own schema uses.
  await php(`${CONNECT}
    mysqli_query($c, "drop table if exists ${TABLE}");
    mysqli_query($c, "create table ${TABLE} (
      id bigint(20) unsigned not null auto_increment,
      name varchar(60) not null default '',
      content longtext,
      created datetime not null default '0000-00-00 00:00:00',
      hits int(11) not null default 0,
      primary key (id)
    )") or exit(1);
  `);
});

afterAll(async () => {
  if (!available) return;
  await php(`${CONNECT} mysqli_query($c, "drop table if exists ${TABLE}");`);
});

withMysql("mysqli connects through the shim, cold and warm", async () => {
  // The first connection after a server start takes caching_sha2_password's
  // RSA exchange; the second takes the cached fast path. Both must work.
  const out = await php(`${CONNECT}
    echo mysqli_get_server_info($c), "|";
    mysqli_close($c);
    ${CONNECT}
    echo mysqli_fetch_row(mysqli_query($c, "select @@session.sql_mode"))[0];
  `);
  expect(out.trim()).toMatch(/^8\.\d+\.\d+\|NO_ENGINE_SUBSTITUTION$/);
});

withMysql("runs a statement and returns rows", async () => {
  const out = await php(`${CONNECT}
    $result = mysqli_query($c, "select 7 as n, 'abc' as s");
    $row = mysqli_fetch_assoc($result);
    echo $row["n"], "|", $row["s"], "|", implode(",", array_map(fn($f) => $f->name, mysqli_fetch_fields($result)));
  `);
  expect(out.trim()).toBe("7|abc|n,s");
});

withMysql("reports insert id and affected rows", async () => {
  const out = await php(`${CONNECT}
    mysqli_query($c, "insert into ${TABLE} (name, content, created, hits) values ('first', 'body', '2024-05-06 07:08:09', 3)");
    echo mysqli_insert_id($c) > 0 ? "has-id" : "no-id", "|", mysqli_affected_rows($c);
  `);
  expect(out.trim()).toBe("has-id|1");
});

withMysql("hands every column back as a string, like wpdb expects", async () => {
  // Core compares ids as strings and unserializes text; an int or a DateTime
  // here would break it. mysqlnd's text protocol gives strings by default.
  const out = await php(`${CONNECT}
    $row = mysqli_fetch_assoc(mysqli_query($c, "select id, name, created, hits from ${TABLE} where name = 'first' limit 1"));
    foreach ($row as $key => $value) { echo $key, "=", gettype($value), " "; }
    echo "| created=", $row["created"];
  `);
  expect(out.trim()).toBe(
    "id=string name=string created=string hits=string | created=2024-05-06 07:08:09",
  );
});

withMysql("reports a SQL error instead of hanging", async () => {
  const out = await php(`${CONNECT}
    $r = mysqli_query($c, "select * from no_such_table");
    echo $r === false && mysqli_error($c) !== "" ? "error-reported" : "no-error";
  `);
  expect(out.trim()).toBe("error-reported");
});

withMysql("survives quotes and unicode through the escaping wpdb uses", async () => {
  const tricky = `it's a "test" — ünïcode \\ backslash`;
  const out = await php(`${CONNECT}
    $v = mysqli_real_escape_string($c, ${JSON.stringify(tricky)});
    mysqli_query($c, "insert into ${TABLE} (name, content, created) values ('quoted', '$v', '2024-01-01 00:00:00')");
    echo mysqli_fetch_assoc(mysqli_query($c, "select content from ${TABLE} where name = 'quoted' limit 1"))["content"];
  `);
  expect(out.trim()).toBe(tricky);
});

test.skipIf(!available || DB_DRIVER !== "mysql")("wpdb boots against MySQL unmodified", async () => {
  const out = await php(
    `
    define("WP_USE_THEMES", false);
    require_once "${WP_VFS}/wp-load.php";
    global $wpdb;
    echo get_class($wpdb), "|", $wpdb->get_var("SELECT 1"), "|", $wpdb->charset, "|";
    echo $wpdb->get_var("SELECT @@SESSION.character_set_client"), "|";
    $mode = $wpdb->get_var("SELECT @@SESSION.sql_mode");
    echo str_contains($mode, "NO_ZERO_DATE") || str_contains($mode, "STRICT_TRANS_TABLES") ? "strict" : "lenient", "|";
    echo preg_match("/^8\\\\./", $wpdb->db_version()) ? "mysql8" : $wpdb->db_version();
  `,
    true,
  );
  // set_charset() and set_sql_mode() ran over the wire, so the session is the one wpdb asked for.
  expect(out.trim()).toBe("wpdb|1|utf8mb4|utf8mb4|lenient|mysql8");
});
