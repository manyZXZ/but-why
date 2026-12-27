// Flat lists whose rows also carry the id of what they are grouped under.
import React, { useEffect, useState } from 'react';
import { load, show } from './page.jsx';

function useList(url) {
  const [list, setList] = useState([]);
  useEffect(() => { load(url).then(setList); }, [url]);
  return list;
}

/** Every line also shows the total of its order. */
function OrderGroups() {
  const orders = useList('/api/orders'), lines = useList('/api/lines');
  return <div>{orders.map((order) => <section key={order.id}><h3>{order.customer}</h3><ul>{lines.filter((line) => line.orderId === order.id).map((line) =>
    <li key={line.id}>{line.name} <b data-t={`quantity-${line.id}`}>{line.quantity}</b> of <i data-t={`total-${line.id}`}>{order.total}</i></li>)}</ul></section>)}</div>;
}

function Line({ line, total }) {
  return <li>{line.name} <b data-t={`quantity-${line.id}`}>{line.quantity}</b> of <i data-t={`total-${line.id}`}>{total}</i></li>;
}
function OrderLines() {
  const orders = useList('/api/orders'), lines = useList('/api/lines');
  return <div>{orders.map((order) => <section key={order.id}><h3>{order.customer}</h3><ul>{lines.filter((line) => line.orderId === order.id).map((line) =>
    <Line key={line.id} line={line} total={order.total} />)}</ul></section>)}</div>;
}

/** This component knows only the lines. Their order is further up. */
function LinesOf({ orderId }) {
  const lines = useList(`/api/lines?order=${orderId}`);
  return <ul>{lines.map((line) => <li key={line.id}>{line.name} <b data-t={`quantity-${line.id}`}>{line.quantity}</b></li>)}</ul>;
}
function LoadedLines() {
  const orders = useList('/api/orders');
  return <div>{orders.map((order) => <section key={order.id}><h3>{order.customer}</h3><LinesOf orderId={order.id} /></section>)}</div>;
}

function Posts() {
  const posts = useList('/api/posts'), comments = useList('/api/comments');
  return <div>{posts.map((post) => <article key={post.id}><h3>{post.title} <b data-t={post.id}>{post.likes}</b></h3>{comments.filter(({ postId }) => postId === post.id).map((comment) =>
    <p key={comment.id}>{comment.text} <b data-t={comment.id}>{comment.likes}</b></p>)}</article>)}</div>;
}

/** Replies stand in the same list as what they reply to. */
function Comments() {
  const comments = useList('/api/comments');
  const under = (parent) => comments.filter((comment) => comment.parentId === parent).map((comment) =>
    <div key={comment.id}><p>{comment.text} <b data-t={comment.id}>{comment.likes}</b></p>{under(comment.id)}</div>);
  return <section>{under(null)}</section>;
}

/** The same as a component that calls itself. It gets its own comment and all of them. */
function Comment({ comment, comments }) {
  return <div><p>{comment.text} <b data-t={comment.id}>{comment.likes}</b></p>
    {comments.filter(({ parentId }) => parentId === comment.id).map((reply) => <Comment key={reply.id} comment={reply} comments={comments} />)}</div>;
}
function CommentTree() {
  const comments = useList('/api/comments');
  return <section>{comments.filter(({ parentId }) => parentId === null).map((comment) => <Comment key={comment.id} comment={comment} comments={comments} />)}</section>;
}

// Keys that count the places, over rows whose ids are small numbers too.
function RankedByServer() {
  const players = useList('/api/ranking');
  return <ol>{players.map((player, i) => <li key={i + 1}>{player.name} <b data-t={player.id}>{player.coins}</b></li>)}</ol>;
}
function OnlyNumbers() {
  const players = useList('/api/ranking');
  return <ol>{players.map((player, i) => <li key={i + 1}><b data-t={player.id}>{player.coins}</b></li>)}</ol>;
}
/** One more row in the same list, with a word as its key: that says nothing about the numbers. */
function WithTotal() {
  const players = useList('/api/ranking');
  return <ol>{[...players.map((player, i) => <li key={i + 1}><b data-t={player.id}>{player.coins}</b></li>), <li key="total">{players.length} players</li>]}</ol>;
}
function WithHead() {
  const players = useList('/api/ranking');
  return <ol>{[<li key="head">Players</li>, ...players.map((player, i) => <li key={i}><b data-t={player.id}>{player.coins}</b></li>)]}</ol>;
}
/** The teams are 1 and 2 and stand in this order, so their keys may only count. A member carries the number of its team, and its own place says nothing about that. */
function Teams() {
  const members = useList('/api/members'), teams = [...new Set(members.map(({ teamId }) => teamId))];
  return <div>{teams.map((team) => <section key={team}><h3>Team {team}</h3>{members.filter(({ teamId }) => teamId === team).map((member, i) => <p key={i}>{member.name} <b data-t={member.id}>{member.coins}</b></p>)}</section>)}</div>;
}
function RankedHere() {
  const players = useList('/api/players');
  return <ol>{[...players].sort((a, b) => b.coins - a.coins).map((player, i) => <li key={i + 1}><i>{i + 1}</i> {player.name} <b data-t={player.id}>{player.coins}</b></li>)}</ol>;
}
/** Shows the rows from the third one on and counts them from 0, as a virtual list does. */
function Window() {
  const players = useList('/api/players');
  return <div>{players.slice(2).map((player, i) => <p key={i + 2}>{player.name} <b data-t={player.id}>{player.coins}</b></p>)}</div>;
}
// The same rows, but these keys are their ids.
/** Dev is player 2 and the fourth child of the page. */
function Profile() {
  const player = useList('/api/players').find(({ id }) => id === 2);
  return player ? <main><h1>Player</h1><p>Since 2026</p><hr /><section key={player.id}><b data-t={player.id}>{player.coins}</b></section></main> : null;
}
function ById() {
  const players = useList('/api/players');
  return <ul>{players.map((player) => <li key={player.id}>{player.name} <b data-t={player.id}>{player.coins}</b></li>)}</ul>;
}
function ByIdSorted() {
  const players = useList('/api/players');
  return <ul>{[...players].sort((a, b) => a.name.localeCompare(b.name)).map((player) => <li key={player.id}>{player.name} <b data-t={player.id}>{player.coins}</b></li>)}</ul>;
}

show({ RankedByServer, OnlyNumbers, WithTotal, WithHead, Teams, RankedHere, Window, Profile, ById, ByIdSorted, OrderGroups, OrderLines, LoadedLines, Posts, Comments, CommentTree });
