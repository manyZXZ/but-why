// A number of the page's own beside product 2, with 3 in stock, that only an answer and another component hold.
import React, { createContext, useContext, useEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from 'react';
import { load, show } from './page.jsx';

function useProduct() {
  const [product, setProduct] = useState(null);
  useEffect(() => { load('/api/product').then(setProduct); }, []);
  return product;
}
const Product = ({ children }) => {
  const product = useProduct();
  return product && <article><h1>{product.name}</h1>{children}</article>;
};
const beside = (Count) => () => <><header><Count /></header><Product /></>;
const Badge = ({ count }) => <p>Cart <b data-t="count">{count}</b></p>;

const InState = () => { const [count] = useState(2); return <p>Cart <b data-t="count">{count}</b></p>; };
const News = () => { const [count] = useState(3); return <p>News <b data-t="count">{count}</b></p>; };
const store = { subscribe: () => () => {}, get: () => 2 };
const InStore = () => { const count = useSyncExternalStore(store.subscribe, store.get); return <p>Cart <b data-t="count">{count}</b></p>; };
const Cart = createContext(2);
const InContext = () => { const count = useContext(Cart); return <p>Cart <b data-t="count">{count}</b></p>; };
const HandedOn = () => { const [count] = useState(2); return <Badge count={count} />; };

/** As Jotai keeps it: a reducer with the value, the store and the atom, which is an object with the first value. Later versions add a function. */
const useAtomValue = (init, value = init, ...more) => {
  const [parts] = useState(() => ({ store: { get: () => value, set() {}, sub: () => () => {} }, atom: { init, toString: () => 'atom1', read() {}, write() {} } }));
  const [[now]] = useReducer((before) => before, undefined, () => [parts.store.get(parts.atom), parts.store, parts.atom, ...more]);
  return now;
};
const InAtom = () => <p>Cart <b data-t="count">{useAtomValue(1, 2)}</b></p>;
const InLaterAtom = () => <p>Cart <b data-t="count">{useAtomValue(1, 2, () => () => {})}</b></p>;
const InNewAtom = () => <p>Cart <b data-t="count">{useAtomValue(2)}</b></p>;
const UserAtom = () => { const user = useAtomValue(null, { id: 'u1', name: 'Ada', coins: 20 }); return <p>{user.name} <b data-t="coins">{user.coins}</b></p>; };

/** Copies one field of the answer into a state of its own. */
const copied = (field) => () => {
  const [value, setValue] = useState(null);
  useEffect(() => { load('/api/product').then((product) => setValue(product[field])); }, []);
  return <p>{field} <b data-t="count">{value}</b></p>;
};

/** Immer revokes a draft after the change. Whoever kept one has an object that throws at every touch. */
const revoked = () => { const { proxy, revoke } = Proxy.revocable({}, {}); revoke(); return proxy; };
const Draft = createContext(null);
function Revoked() {
  const [user] = useState(() => ({ id: 'u1', name: 'Ada', coins: 20, draft: revoked(), list: [revoked()] }));
  useState(revoked);
  useRef(revoked());
  useMemo(revoked, []);
  useContext(Draft);
  return <p>{user.name} <b data-t="coins">{user.coins}</b></p>;
}
const last = revoked();

show({ InState: beside(InState), InStore: beside(InStore), InContext: beside(InContext), HandedOn: beside(HandedOn), InAtom: beside(InAtom), InLaterAtom: beside(InLaterAtom), InNewAtom: beside(InNewAtom),
  AsChild: () => <Product><InState /></Product>, InStock: beside(News), Price: copied('price'), Stock: copied('stock'),
  UserAtom, Revoked: () => <Draft.Provider value={last}><Revoked /></Draft.Provider> });
