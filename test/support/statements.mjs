import { dice } from './truth.mjs';

const UUID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

/** The tables of the generated statements, as `otherCatalog` takes them. MySQL compares texts in any letters, unless `isExact`. */
export const tablesOf = (dialect, isExact = dialect === 'sqlite') => {
  const any = isExact ? '' : '~', whole = dialect === 'mysql' ? 'int4' : 'int8';
  return { 'users+': `id text*${any}, name text${any}, email text${any}, coins ${whole}, active ${whole}, manager_id text${any}`, 'items+': `id ${whole}*!, name text${any}, n ${whole}, price float8`,
    things: `id ${whole}*!, label text${any}, n ${whole}`, members: `team_id text*${any}, user_id text*${any}, role text${any}`, parts: `id ${whole}*, qty ${whole}, price ${whole}, total ${whole}=qty,price, note text${any}`,
    ...(dialect === 'mysql' && { posts: `id int4*!, title text${any}, body text${any}, updated_at timestamp(3)^` }) };
};

export const schemaOf = (dialect, isExact) => {
  const text = dialect === 'mysql' ? `varchar(60)${isExact ? ' collate utf8mb4_bin' : ''}` : 'text', number = dialect === 'mysql' ? 'int auto_increment primary key' : 'integer primary key';
  return `create table users (id ${text} not null primary key, name ${text}, email ${text} unique, coins int, active int default 1, manager_id ${text});
    create table items (id ${number}, name ${text} unique, n int default 3, price ${dialect === 'mysql' ? 'double' : 'real'}); create table things (id ${number}, label ${dialect === 'mysql' ? text : 'text collate binary'} default 'new', n int);
    create table members (team_id ${text}, user_id ${text}, role ${text} default 'guest', primary key (team_id, user_id));
    create table parts (id int not null primary key, qty int, price int, total int generated always as (qty * price) stored, note ${text});
    ${dialect === 'mysql' ? `create table posts (id ${number}, title ${text}, body ${text}, updated_at timestamp(3) null default '2020-01-01 00:00:00' on update current_timestamp(3));
    insert into posts (title, body) values ('One', 'a'), ('Two', 'b');` : ''}
    insert into users values ('u1', 'Ada', 'ada@x', 50, 1, 'u2'), ('u2', 'Bob', 'bob@x', 20, 0, 'u3'), ('u3', 'Cem', 'cem@x', 70, 1, null), ('${UUID}', 'Dan', 'dan@x', 5, 0, 'u1');
    insert into items (name, n, price) values ('Mug', 1, 2.5), ('Cup', 2, 3), ('Hat', 3, null); insert into things (label, n) values ('a', 1), ('b', 2), ('a', 3);
    insert into members values ('t1', 'u1', 'admin'), ('t1', 'u2', 'member'), ('t2', 'u1', 'guest'); insert into parts (id, qty, price, note) values (1, 2, 5, 'x'), (2, 3, 7, null);`;
};

const COLUMNS = { users: { id: ['u1', 'u2', 'u3', 'n1', 'n2', 'U1', 'u2 ', UUID, UUID], name: ['Ada', "O'Neil", 'a -- b', null, 'x /* y', 'back\\slash'], email: ['ada@x', 'bob@x', 'new@x', 'new2@x', null], coins: [0, 5, 20, 50, null], active: [0, 1], manager_id: ['u1', null] },
  items: { id: [1, 2, 3, 40, null], name: ['Mug', 'Cup', 'Pen', 'Ink'], n: [1, 2, 9, null], price: [2.5, 1, null] }, things: { id: [1, 2, 3, 40, null], label: ['a', 'b', 'c?', null], n: [1, 5, null] },
  members: { team_id: ['t1', 't2', 't3'], user_id: ['u1', 'u2', 'U2'], role: ['admin', 'guest', null] }, parts: { id: [1, 2, 3], qty: [1, 2, 6], price: [5, 8], note: ['x', 'y', null] },
  posts: { id: [1, 2, 9, null], title: ['One', 'Two', 'Six'], body: ['a', 'z', null], updated_at: ['2026-12-28 09:00:00.500'] } };
const KEYS = { users: ['id'], items: ['id'], things: ['id'], members: ['team_id', 'user_id'], parts: ['id'], posts: ['id'] }, UNIQUE = { users: ['email'], items: ['name'] };
const NUMBERS = new Set(['coins', 'active', 'n', 'qty', 'price', 'id']);

/** Statements of every kind, put together from pieces. Some of them are wrong, and the database says so. */
export function* statementsFor(dialect, count, seed) {
  const isMysql = dialect === 'mysql', { below, one, maybe } = dice(seed), tables = Object.keys(COLUMNS).filter((table) => isMysql || table !== 'posts');
  for (let number = 0; number < count; number++) {
    const params = [], names = [], style = isMysql ? '?' : one(['?', '?', '?', '?1', ':', '@', '$']);
    const quote = (name) => one([name, name, `\`${name}\``, ...(isMysql ? [name.toUpperCase()] : [`"${name}"`, `[${name}]`, name.toUpperCase()])]);
    const table = (name) => maybe(isMysql ? 'shop.' : 'main.', 0.15) + (isMysql ? one([name, `\`${name}\``]) : quote(name));
    const text = (value) => `'${(isMysql ? value.replaceAll('\\', '\\\\') : value).replaceAll("'", isMysql && below(2) ? "\\'" : "''")}'`;
    const place = (value) => {
      params.push(value);
      if (style === '?') return '?';
      names.push(style === '?1' ? String(params.length) : `p${params.length}`);
      return style === '?1' ? `?${params.length}` : `${style}p${params.length}`;
    };
    const value = (it) => {
      const plain = below(3) ? place(it) : it === null ? 'null' : typeof it === 'string' ? text(it) : String(it);
      return below(12) ? plain : it === null || typeof it === 'string' ? `cast(${plain} as ${isMysql ? 'char' : 'text'})` : Number.isInteger(it) ? `cast(${plain} as ${isMysql ? 'signed' : 'integer'})` : `(${plain})`;
    };
    const comment = () => one(['', '', '', ' /* id = 7 */', isMysql ? ' # or 1\n' : ' -- or 1\n', ' -- and\n']);
    const own = (name, alias) => (alias ? `${alias}.` : '') + quote(name), pick = (on, column) => one(COLUMNS[on][column]);

    /** A condition that is no equality for the whole key, or one that hides it. */
    const other = (on, alias) => {
      const column = one(Object.keys(COLUMNS[on])), it = own(column, alias), key = own(KEYS[on][0], alias), id = () => value(pick(on, KEYS[on][0]) ?? 1);
      return one([() => `${it} is not null`, () => `${it} is null`, () => `not ${it} = ${value(pick(on, column))}`, () => `(${key} = ${id()} or ${it} is null)`, () => `${key} <> ${id()}`, () => `${key} in (${id()}, ${id()})`,
        () => `${it} between ${value(1)} and ${value(60)}`, () => `case when ${it} = ${value(1)} and ${key} = ${id()} then 1 else 1 end = 1`, () => `lower(${key}) = ${id()}`, () => `${key} = coalesce(${id()}, 1)`,
        () => `exists (select 1 from users where ${quote('id')} = ${value('u1')})`, () => `${key} not in (${id()})`, () => `(${key} = ${id()}) = 0`, () => `1 = 1`, () => `${it} between 0 and ${key} = ${id()}`,
        () => `${key} >= (select min(id) from ${on === 'members' ? 'users' : on} where ${isMysql && on === 'x' ? 1 : 'id'} is not null)`, () => (isMysql ? `(${key} = ${id()} xor ${it} is null)` : `${key} || '' = ${id()}`), () => (isMysql ? `(${key} = ${id()} || 1)` : `${it} notnull`),
        () => `${key} = ${id()} + 0`, () => `${key} like ${id()}`])();
    };
    const isKey = (on, alias, ids) => {
      const both = KEYS[on].map((column, index) => [own(column, alias), value(ids?.[index] ?? pick(on, column))]);
      if (both.length > 1 && !below(3)) return `(${both.map(([column]) => column)}) = (${both.map(([, it]) => it)})`;
      return both.map(([column, it]) => one([`${column} = ${it}`, `${column} = ${it}`, `(${column}) = (${it})`, `${it} = ${column}`, `${column} in (${it})`, `${column} ${isMysql ? '<=>' : one(['==', 'is'])} ${it}`])).join(isMysql ? one([' and ', ' && ']) : ' and ');
    };
    const where = (on, alias) => {
      const key = () => isKey(on, alias), rest = () => other(on, alias), up = maybe('where', 0.8) || 'WHERE';
      return one([() => `${up} ${key()}`, () => `${up} ${key()}`, () => `${up} (${key()} and ${rest()})`, () => `${up} ${rest()} and ${key()}`, () => `${up} ${rest()} and (${rest()} and ${key()})`, () => `${up} ${rest()}`, () => `${up} ${rest()} or ${key()}`, () => `${up} not (${key()})`, () => `${up} ${own(KEYS[on][0], alias)} = ${value(0)}`, () => ''])();
    };
    const set = (on, alias, { fresh = null, isKeyToo = false } = {}) => {
      const free = Object.keys(COLUMNS[on]).filter((column) => (isKeyToo && !below(6)) || !KEYS[on].includes(column)), columns = free.filter((_, index) => index === number % free.length || !below(3));
      return columns.map((column) => {
        const it = own(column, alias), next = () => value(pick(on, column)), isNumber = NUMBERS.has(column);
        return `${isMysql && alias ? `${alias}.` : ''}${quote(column)} = ${one([next, next, next, () => it, () => `coalesce(${next()}, ${it})`, () => `ifnull(${value(null)}, ${it})`, () => `case when ${it} = 1 then ${next()} else ${it} end`,
          ...(isNumber ? [() => `${it} + ${value(5)}`, () => `${it} - 1`, () => `${value(3)} + ${it}`, () => `${it} * 2`, () => `-5`, () => `${it} + 1 + 1`, () => `${value(9)} - ${it}`] : [() => `lower(${it})`]), ...(isMysql ? [() => 'default'] : []),
          ...(fresh ? [() => fresh(column), () => fresh(column), () => fresh(column), () => `coalesce(${fresh(column)}, ${it})`] : [])])()}${comment()}`;
      }).join(', ');
    };
    const returning = (on) => (isMysql || below(3) ? '' : ` returning ${one(['*', KEYS[on][0], 'rowid', '*, 1 as one', "'x' as x"])}`);

    const insert = (on) => {
      const all = Object.keys(COLUMNS[on]), hasList = below(5) > 0 || on === 'parts' && isMysql, left = hasList ? all.filter((column, index) => below(4) || KEYS[on].includes(column) && below(3) || index === 1) : all, columns = hasList && below(2) ? left.reverse() : left;
      const rows = below(3) ? 1 : 1 + below(3), how = below(10), unique = one([...KEYS[on].length > 1 ? [KEYS[on]] : [KEYS[on]], ...UNIQUE[on] ? [UNIQUE[on]] : []]);
      const list = hasList ? ` (${columns.map((column) => quote(column))})` : '', isDefault = (column) => isMysql && !below(5) && column !== 'title';
      const lists = () => Array.from({ length: rows }, () => `${isMysql && !below(9) ? 'row' : ''}(${columns.map((column) => (isDefault(column) ? 'default' : value(pick(on, column))))})`);
      const same = lists(), values = same.some((row) => row.startsWith('row')) ? `values ${same.map((row) => (row.startsWith('row') ? row : `row${row}`))}` : `${isMysql && !below(9) ? 'value' : 'values'} ${same}`;
      if (how === 0 && isMysql && columns.length) return `insert into ${table(on)} set ${columns.map((column) => `${quote(column)} = ${value(pick(on, column))}`)}`;
      if (how === 1) return `insert into ${table(on)}${list || ` (${all})`} select ${(hasList ? columns : all).map((column) => value(pick(on, column)))}${isMysql ? ' from dual' : ''} where not exists (select 1 from ${on} where ${KEYS[on][0]} = ${value(pick(on, KEYS[on][0]))})`;
      if (how === 2) return `${isMysql || below(2) ? 'replace' : 'insert or replace'} into ${table(on)}${list} ${values}${returning(on)}`;
      if (how === 3) return `insert ${isMysql ? 'ignore' : 'or ignore'} into ${table(on)}${list} ${values}${returning(on)}`;
      if (how === 4) return isMysql ? `insert into ${table(on)} () values ()` : `insert into ${table(on)} default values${returning(on)}`;
      if (how > 7) return `insert into ${table(on)}${list} ${values}${returning(on)}`;
      if (!isMysql) {
        const alias = maybe('t', 0.3), target = `(${unique.map((column) => quote(column))})`;
        return `insert into ${table(on)}${alias && ` as ${alias}`}${list} ${values} on conflict ${maybe(target, 0.9)} ${one(['do nothing', ...Array(4).fill(`do update set ${set(on, alias, { fresh: (column) => `excluded.${quote(column)}`, isKeyToo: true })}${maybe(' where excluded.rowid is not null', 0)}`)])}${returning(on)}`;
      }
      const isNamed = !below(3) && !values.startsWith('values row');
      return `insert into ${table(on)}${list} ${values}${isNamed ? ' as new' : ''} on duplicate key update ${set(on, isNamed ? on : '', { fresh: (column) => (isNamed ? `new.${quote(column)}` : `values(${quote(column)})`), isKeyToo: true })}`;
    };
    const update = (on) => {
      const alias = maybe('t', 0.3), called = `${table(on)}${alias && `${isMysql && below(2) ? '' : ' as'} ${alias}`}`, more = one(tables.filter((name) => name !== on));
      if (isMysql && !below(5)) return `update ${called} join ${more} m on ${isKey(more, 'm')} set ${set(on, alias || on, { isKeyToo: true })} ${where(on, alias || on)}`;
      if (!isMysql && !below(5)) return `update ${called} set ${set(on, '').replaceAll(/= (?=[a-z"`[][\w"`\]]* [-+*] )/gi, `= ${alias || on}.`)} from ${more} as m where ${isKey(more, 'm')} and ${isKey(on, alias || on)}${returning(on)}`;
      return `update ${isMysql ? '' : maybe('or ignore ', 0.1)}${called} set ${set(on, isMysql ? alias : '', { isKeyToo: true })} ${where(on, alias)}${returning(on)}`;
    };
    const remove = (on) => {
      const alias = maybe('t', 0.3), more = one(tables.filter((name) => name !== on));
      if (isMysql && !below(4)) return one([`delete t from ${on} t join ${more} m on ${isKey(more, 'm')} ${where(on, 't')}`, `delete from t using ${on} as t, ${more} m where ${isKey(on, 't')}`]);
      return `delete from ${table(on)}${alias && ` as ${alias}`} ${where(on, alias)}${returning(on)}`;
    };
    const select = (on) => {
      const more = one(tables), alias = one(['t', on]), as = alias === on ? '' : ` ${alias}`, from = `${table(on)}${as}`, all = one(['*', `${alias}.*`, KEYS[on].map((column) => own(column, alias)).join() + ', 1 as x', own(Object.keys(COLUMNS[on]).at(-1), alias)]);
      const extra = () => `(select ${Object.keys(COLUMNS[on])[0]} from ${on} where ${isKey(on, '')}) as extra`, key = Object.keys(COLUMNS[on]).slice(0, 2).join();
      return one([() => `select ${all} from ${from} ${where(on, alias)}`, () => `select ${all} from ${from} ${where(on, alias)} order by 1 limit 2`, () => `select ${alias}.*, m.* from ${from} ${one(['join', 'left join', 'cross join'])} ${more} m on ${isKey(more, 'm')} ${where(on, alias)}`,
        () => `select a.${KEYS[on][0]}, b.* from ${on} a, ${on} b ${where(on, 'a')}`, () => `select ${key} from ${on} ${where(on, '')} union ${maybe('all')} select ${Object.keys(COLUMNS[more]).slice(0, 2)} from ${more}`,
        () => `select * from (select ${key} from ${on} ${where(on, '')}) s`, () => `select * from (select ${key} from ${on} union all select ${Object.keys(COLUMNS[more]).slice(0, 2)} from ${more}) s`, () => `with w as (select * from ${on} ${where(on, '')}) select w.*, ${extra()} from w`,
        () => `with w as (select * from ${on}) select a.*, b.* from w a join w b on a.${KEYS[on][0]} <> b.${KEYS[on][0]}`, () => `select ${all}, ${extra()} from ${from} ${where(on, alias)}`, () => `select count(*), max(${KEYS[on][0]}) from ${on} ${where(on, '')}`,
        () => `with recursive w(id, up) as (select id, manager_id from users where id = 'u1' union all select u.id, u.manager_id from users u join w on w.up = u.id) select * from w`, () => `select distinct ${KEYS[on][0]} from ${from} group by ${KEYS[on][0]} having count(*) > 0`])();
    };
    const sql = one([insert, insert, update, update, remove, select, select])(one(tables)), mark = maybe('/* app: id = 1 */ ', 0.1);
    yield { text: `${mark}${sql}${maybe(';', 0.1)}`, params, ...(names.length && { names }) };
  }
}
