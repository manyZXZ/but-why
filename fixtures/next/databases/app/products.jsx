import Buttons from './buttons';

export default function Products({ rows, reload }) {
  return <table><tbody>{rows.map(({ id, name, price, stock }) =>
    <tr key={id} data-product={id}>
      <td>{name}</td><td className="price">{price}</td><td className="stock">{stock}</td>
      <td><Buttons id={id} reload={reload} /></td>
    </tr>
  )}</tbody></table>;
}
