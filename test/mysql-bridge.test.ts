import { afterAll, beforeAll, expect, test } from "bun:test";
import type { SQL } from "bun";
import { createInterpreter } from "bun-php";
import { createMysql, createSpawnHandler } from "../src/db";
import { MYSQL_COMMAND } from "../src/mysql-bridge";

const TABLE = "bun_bridge_probe";

/** These need the container from docker-compose.yml; skip rather than fail without it. */
async function mysqlReachable(): Promise<boolean> {
  const sql = createMysql();
  try {
    await sql.unsafe("select 1");
    return true;
  } catch {
    return false;
  } finally {
    await sql.end();
  }
}

const available = await mysqlReachable();
const withMysql = test.skipIf(!available);

if (!available) {
  console.log(`  (mysql not reachable — skipping; run \`docker compose up -d\`)`);
}

let sql: SQL;

beforeAll(async () => {
  if (!available) return;
  sql = createMysql();
  await sql.unsafe(`drop table if exists ${TABLE}`);
  // Mirrors the shapes WordPress's own schema uses.
  await sql.unsafe(`create table ${TABLE} (
    id bigint(20) unsigned not null auto_increment,
    name varchar(60) not null default '',
    content longtext,
    created datetime not null default '0000-00-00 00:00:00',
    hits int(11) not null default 0,
    primary key (id)
  )`);
});

afterAll(async () => {
  if (!available) return;
  await sql.unsafe(`drop table if exists ${TABLE}`);
  await sql.end();
});

/** Run PHP with both bridges wired up, the way the server and setup do. */
async function php(code: string): Promise<string> {
  const bridge = createMysql();
  try {
    const interpreter = createInterpreter({
      phpVersion: "8.5",
      spawn: createSpawnHandler({ mysql: bridge }),
    });
    const { stdout, stderr, exitCode } = await interpreter.cli(["php", "-r", code]);
    if (exitCode !== 0) throw new Error(`PHP exited ${exitCode}: ${stderr}\n${stdout}`);
    return stdout;
  } finally {
    await bridge.end();
  }
}

/** The payload the db.php drop-in builds: base64 JSON wrapping base64 SQL. */
function payload(statement: string): string {
  const json = JSON.stringify({ sql: Buffer.from(statement).toString("base64") });
  return Buffer.from(json).toString("base64");
}

withMysql("PHP reaches MySQL only through the bridge", async () => {
  // mysqli is compiled into the build, but there is no socket for it to use.
  const out = await php(`
    mysqli_report(MYSQLI_REPORT_OFF);
    $c = @mysqli_connect("127.0.0.1", "wordpress", "wordpress", "wordpress", 3307);
    echo $c ? "unexpected-direct-connection" : "no-socket";
  `);
  expect(out.trim()).toBe("no-socket");
});

withMysql("runs a statement and returns rows", async () => {
  const out = await php(`
    $raw = shell_exec("${MYSQL_COMMAND} " . ${JSON.stringify(payload("select 7 as n, 'abc' as s"))});
    $res = json_decode(base64_decode(trim($raw)), true);
    echo $res["rows"][0]["n"], "|", $res["rows"][0]["s"], "|", implode(",", $res["columns"]);
  `);
  expect(out.trim()).toBe("7|abc|n,s");
});

withMysql("reports insert id and affected rows", async () => {
  const insert = `insert into ${TABLE} (name, content, created, hits) values ('first', 'body', '2024-05-06 07:08:09', 3)`;
  const out = await php(`
    $raw = shell_exec("${MYSQL_COMMAND} " . ${JSON.stringify(payload(insert))});
    $res = json_decode(base64_decode(trim($raw)), true);
    echo $res["insertId"] > 0 ? "has-id" : "no-id", "|", $res["rowsAffected"];
  `);
  expect(out.trim()).toBe("has-id|1");
});

withMysql("hands every column back as a string, like mysqli", async () => {
  // wpdb on mysqli returns strings, and core depends on it — an int id or a
  // Date would break comparisons and maybe_unserialize().
  const out = await php(`
    $raw = shell_exec("${MYSQL_COMMAND} " . ${JSON.stringify(
      payload(`select id, name, created, hits from ${TABLE} where name = 'first' limit 1`),
    )});
    $row = json_decode(base64_decode(trim($raw)), true)["rows"][0];
    foreach ($row as $key => $value) { echo $key, "=", gettype($value), " "; }
    echo "| created=", $row["created"];
  `);
  // A DATETIME must come back in MySQL's own format, not an ISO timestamp.
  expect(out.trim()).toBe(
    "id=string name=string created=string hits=string | created=2024-05-06 07:08:09",
  );
});

withMysql("reports a SQL error instead of hanging", async () => {
  const out = await php(`
    $raw = shell_exec("${MYSQL_COMMAND} " . ${JSON.stringify(payload("select * from no_such_table"))});
    $res = json_decode(base64_decode(trim($raw)), true);
    echo isset($res["error"]) ? "error-reported" : "no-error";
  `);
  expect(out.trim()).toBe("error-reported");
});

withMysql("survives quotes and unicode round-tripping through the bridge", async () => {
  const tricky = `it's a "test" — ünïcode \\ backslash`;
  // Inserted through the driver, read back through the bridge: escaping the
  // literal by hand here would only test the test.
  await sql.unsafe(
    `insert into ${TABLE} (name, content, created) values ('quoted', ?, '2024-01-01 00:00:00')`,
    [tricky],
  );

  const out = await php(`
    $raw = shell_exec("${MYSQL_COMMAND} " . ${JSON.stringify(
      payload(`select content from ${TABLE} where name = 'quoted' limit 1`),
    )});
    echo json_decode(base64_decode(trim($raw)), true)["rows"][0]["content"];
  `);
  expect(out.trim()).toBe(tricky);
});
