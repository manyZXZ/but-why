// The user has 20 coins, and the pack "small" costs 20. Nothing on the page but the key says that these are two things.
import React, { Children, cloneElement, Fragment, Suspense, useEffect, useState } from 'react';
import { load, show } from './page.jsx';

const PACKS = [{ id: 'small', title: 'Small pack', price: 20 }, { id: 'large', title: 'Large pack', price: 90 }];
const Pack = ({ title, price }) => <p><span>{title}</span> <b data-t={title}>{price}</b></p>;
const Stat = ({ label, value }) => <p>{label} <b data-t="stat">{value}</b></p>;
/** Every page holds the user, whose coins are the only 20 that came from the database. */
function withMe(Page) {
  return () => {
    const [me, setMe] = useState(null);
    useEffect(() => { load('/api/me').then(setMe); }, []);
    return me && <main><h1>{me.name}</h1><Page me={me} /></main>;
  };
}
const packs = (each) => withMe(() => <div>{PACKS.map(each)}</div>);
const fields = ({ title, price }) => ({ title, price });

// Kits do this to their children.
const Cloned = ({ children }) => <div>{Children.map(children, (child) => cloneElement(child, { size: 'l' }))}</div>;
const Wrapped = ({ children }) => <div>{Children.map(children, (child) => <div className="cell">{child}</div>)}</div>;
const Listed = ({ children }) => <div>{Children.toArray(children)}</div>;
const Celled = ({ children }) => <div>{Children.toArray(children).map((child, i) => <div key={`cell-${i}`}>{child}</div>)}</div>;
const Counted = ({ children }) => <div>{Children.map(children, (child) => cloneElement(child))}</div>;
const Rekeyed = ({ children }) => <div>{Children.map(children, (child, i) => cloneElement(child, { key: i }))}</div>;
const Divided = ({ children }) => <div>{Children.toArray(children).flatMap((child, i) => (i ? [<hr key={`line-${i}`} />, child] : [child]))}</div>;
/** A box around each child, as an animated list has it. */
const Boxed = ({ children }) => Children.toArray(children).map((child) => <Box key={child.key}>{child}</Box>);
const Box = ({ children }) => <div>{children}</div>;
/** Takes its parts as the Collapse and the Tabs of Ant Design do, and writes their keys itself. */
const Collapse = ({ items }) => <div>{items.map(({ key, label, children }) => <section key={key}><h3>{label}</h3>{children}</section>)}</div>;
const Steps = ({ names, children }) => <div>{names.map((name, i) => <section key={name}>{children[i]}</section>)}</div>;
/** Starts anew for every key, as a page transition does. */
const Fade = ({ children }) => <section>{children}</section>;
const Through = ({ children }) => children;
const Keyed = ({ children }) => <Fragment key="content">{children}</Fragment>;
const Home = ({ me }) => <Stat label="Balance" value={me.coins} />;
const [CHOSEN] = PACKS;
const parts = (keyOf) => PACKS.map((pack, i) => ({ key: keyOf(pack, i), label: pack.title, children: <Pack {...fields(pack)} /> }));
/** The coins are the third figure, and every figure has its place as its key. */
const figures = (me) => [3, 7, me.coins].map((value, i) => (i === 2 ? <Stat key={i} label="Balance" value={value} /> : <p key={i}>{value}</p>));

show({
  Own: packs((pack) => <Pack key={pack.id} {...fields(pack)} />),
  Around: packs((pack) => <li key={pack.id}><i>New</i><Pack {...fields(pack)} /></li>),
  Fragments: packs((pack) => <Fragment key={pack.id}><hr /><Pack {...fields(pack)} /></Fragment>),
  KitFragments: withMe(() => <Box>{PACKS.map((pack) => <Fragment key={pack.id}><hr /><Pack {...fields(pack)} /></Fragment>)}</Box>),
  Cloned: withMe(() => <Cloned>{PACKS.map((pack) => <Pack key={pack.id} {...fields(pack)} />)}</Cloned>),
  Wrapped: withMe(() => <Wrapped>{PACKS.map((pack) => <Pack key={pack.id} {...fields(pack)} />)}</Wrapped>),
  Listed: withMe(() => <Listed>{PACKS.map((pack) => <Pack key={pack.id} {...fields(pack)} />)}</Listed>),
  One: withMe(() => <div>{PACKS.slice(0, 1).map((pack) => <li key={pack.id}><Pack {...fields(pack)} /></li>)}</div>),
  Grouped: withMe(() => <div>{['starter', 'pro'].map((group, i) => <section key={group}>{PACKS.slice(i, i + 1).map((pack, place) => <Pack key={place} {...fields(pack)} />)}</section>)}</div>),
  InBoxes: withMe(() => <Boxed>{PACKS.map((pack) => <li key={pack.id}><Pack {...fields(pack)} /></li>)}</Boxed>),
  NewKeys: withMe(() => <Rekeyed>{PACKS.map((pack) => <Pack key={pack.id} {...fields(pack)} />)}</Rekeyed>),
  TwoKits: withMe(() => <Listed>{Children.toArray(PACKS.map((pack) => <Pack key={pack.id} {...fields(pack)} />))}</Listed>),
  Numbers: packs((pack, i) => <Pack key={2 - i} {...fields(pack)} />),
  KitNumbers: withMe(() => <Boxed>{PACKS.map((pack, i) => <Pack key={2 - i} {...fields(pack)} />)}</Boxed>),
  // One pack at a time. A new key starts everything in the box anew.
  Chosen: withMe(() => <div><Fade key={CHOSEN.id}><Pack {...fields(CHOSEN)} /></Fade></div>),
  Dialog: withMe(() => <div><ul>{PACKS.map(({ id, title }) => <li key={id}>{title}</li>)}</ul><dialog open key={CHOSEN.id}><Pack {...fields(CHOSEN)} /></dialog></div>),
  Waiting: withMe(() => <Suspense key={CHOSEN.id} fallback="One moment"><Pack {...fields(CHOSEN)} /></Suspense>),
  LoneFragment: withMe(() => <div><Fragment key={CHOSEN.id}><hr /><Pack {...fields(CHOSEN)} /></Fragment></div>),
  BareFragment: withMe(() => <Fragment key={CHOSEN.id}><hr /><Pack {...fields(CHOSEN)} /></Fragment>),
  FragmentInBox: withMe(() => <Fade><Fragment key={CHOSEN.id}><hr /><Pack {...fields(CHOSEN)} /></Fragment></Fade>),
  FragmentInKit: withMe(() => <Through><Fragment key={CHOSEN.id}><hr /><Pack {...fields(CHOSEN)} /></Fragment></Through>),
  FragmentWaiting: withMe(() => <Suspense fallback="One moment"><Fragment key={CHOSEN.id}><hr /><Pack {...fields(CHOSEN)} /></Fragment></Suspense>),
  GlobalId: withMe(() => <div><Fade key="gid://shop/Pack/small"><Pack {...fields(CHOSEN)} /></Fade></div>),
  Encoded: withMe(() => <div><Fade key="UGFjazpzbWFsbA=="><Pack {...fields(CHOSEN)} /></Fade></div>),
  OneLink: withMe(() => <nav>{['/small'].map((address) => <a key={address} href={address}><Pack {...fields(CHOSEN)} /></a>)}</nav>),
  Items: withMe(() => <Collapse items={parts(({ id }) => id)} />),
  ItemNumbers: withMe(() => <Collapse items={parts((_, i) => 4 + 5 * i)} />),
  Names: withMe(() => <Steps names={PACKS.map(({ id }) => id)}><Pack {...fields(PACKS[0])} /><Pack {...fields(PACKS[1])} /></Steps>),
  // Here the coins are the user's, but nobody can tell such a key from the name of a pack.
  Panel: withMe(({ me }) => <Fade><section key="wallet"><Stat label="Balance" value={me.coins} /></section></Fade>),
  Beside: withMe(({ me }) => <Fade><h2>Wallet</h2><section key="wallet"><Stat label="Balance" value={me.coins} /></section></Fade>),
  Panels: withMe(({ me }) => <div>{me.coins > 0 && <section key="wallet"><Stat label="Balance" value={me.coins} /></section>}{me.coins < 0 && <section key="debt">Debt</section>}</div>),
  // These keys say nothing about the value.
  Alone: withMe(({ me }) => <Stat label="Balance" value={me.coins} />),
  KeyOfKit: withMe(({ me }) => <Keyed><Stat label="Balance" value={me.coins} /></Keyed>),
  Places: packs((pack, i) => <Pack key={i + 1} {...fields(pack)} />),
  ItemPlaces: withMe(() => <Collapse items={parts((_, i) => i)} />),
  Unnamed: withMe(() => <Counted><Pack {...fields(PACKS[0])} /><Pack {...fields(PACKS[1])} /></Counted>),
  Transition: withMe(({ me }) => <div>{['/shop', '/old'].map((address) => <Fade key={address}>{address === '/shop' && <Home me={me} />}</Fade>)}</div>),
  Cells: withMe(({ me }) => <Celled><Stat label="Balance" value={me.coins} /><p>Level 3</p></Celled>),
  KitPlaces: withMe(({ me }) => <Listed>{figures(me)}</Listed>),
  BoxPlaces: withMe(({ me }) => <Boxed>{figures(me)}</Boxed>),
  CellPlaces: withMe(({ me }) => <Celled>{figures(me)}</Celled>),
  Lines: withMe(({ me }) => <Divided>{figures(me)}</Divided>),
  NewPlaces: withMe(({ me }) => <Rekeyed><Stat label="Balance" value={me.coins} /><p>Level 3</p></Rekeyed>),
  BoxTransition: withMe(({ me }) => <Boxed><section key="/shop"><Stat label="Balance" value={me.coins} /></section></Boxed>),
  Question: withMe(({ me }) => <Suspense key="q=shoe&page=2" fallback="One moment"><Stat label="Balance" value={me.coins} /></Suspense>),
  // What three server components with these keys leave in the browser. The test makes them the owners.
  Served() {
    const { keys, inCells, inTabs } = window.data, Kit = inCells ? Celled : Box;
    const page = <Kit>{[3, 7, 20].map((value, i) => <p key={keys[i]}><b data-t={i === 2 ? 'stat' : `figure ${i}`}>{value}</b></p>)}</Kit>;
    return inTabs ? <Collapse items={[{ key: 'wallet', label: 'Wallet', children: page }]} /> : page;
  },
  Record: withMe(({ me }) => <div>{[me].map((user) => <b key={user.id} data-t="stat">{user.coins}</b>)}</div>),
});
