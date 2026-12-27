// The user has 20 coins, and the pack "small" costs 20. Nothing on the page but the key says that these are two things.
import React, { Children, cloneElement, Fragment, useEffect, useState } from 'react';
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
/** Starts anew for every key, as a page transition does. */
const Fade = ({ children }) => <section>{children}</section>;
const Home = ({ me }) => <Stat label="Balance" value={me.coins} />;
/** The coins are the third figure, and every figure has its place as its key. */
const figures = (me) => [3, 7, me.coins].map((value, i) => (i === 2 ? <Stat key={i} label="Balance" value={value} /> : <p key={i}>{value}</p>));

show({
  Own: packs((pack) => <Pack key={pack.id} {...fields(pack)} />),
  Around: packs((pack) => <li key={pack.id}><i>New</i><Pack {...fields(pack)} /></li>),
  Fragments: packs((pack) => <Fragment key={pack.id}><hr /><Pack {...fields(pack)} /></Fragment>),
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
  // These keys say nothing about the value.
  Alone: withMe(({ me }) => <Stat label="Balance" value={me.coins} />),
  Places: packs((pack, i) => <Pack key={i + 1} {...fields(pack)} />),
  Unnamed: withMe(() => <Counted><Pack {...fields(PACKS[0])} /><Pack {...fields(PACKS[1])} /></Counted>),
  Transition: withMe(({ me }) => <div>{['/shop', '/old'].map((address) => <Fade key={address}>{address === '/shop' && <Home me={me} />}</Fade>)}</div>),
  Panel: withMe(({ me }) => <Fade><section key="wallet"><Stat label="Balance" value={me.coins} /></section></Fade>),
  Beside: withMe(({ me }) => <Fade><h2>Wallet</h2><section key="wallet"><Stat label="Balance" value={me.coins} /></section></Fade>),
  Panels: withMe(({ me }) => <div>{me.coins > 0 && <section key="wallet"><Stat label="Balance" value={me.coins} /></section>}{me.coins < 0 && <section key="debt">Debt</section>}</div>),
  Cells: withMe(({ me }) => <Celled><Stat label="Balance" value={me.coins} /><p>Level 3</p></Celled>),
  KitPlaces: withMe(({ me }) => <Listed>{figures(me)}</Listed>),
  BoxPlaces: withMe(({ me }) => <Boxed>{figures(me)}</Boxed>),
  CellPlaces: withMe(({ me }) => <Celled>{figures(me)}</Celled>),
  Lines: withMe(({ me }) => <Divided>{figures(me)}</Divided>),
  NewPlaces: withMe(({ me }) => <Rekeyed><Stat label="Balance" value={me.coins} /><p>Level 3</p></Rekeyed>),
  BoxTransition: withMe(({ me }) => <Boxed><section key="/shop"><Stat label="Balance" value={me.coins} /></section></Boxed>),
  Record: withMe(({ me }) => <div>{[me].map((user) => <b key={user.id} data-t="stat">{user.coins}</b>)}</div>),
});
