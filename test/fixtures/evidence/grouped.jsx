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

show({ OrderGroups, OrderLines, LoadedLines, Posts, Comments, CommentTree });
