import penguin from './assets/penguin.svg';

export function PenguinIcon({className = ''}: {className?: string}) {
 return <span className={`penguin-icon ${className}`} aria-hidden="true"><img src={penguin} alt="" /></span>;
}

export {penguin};
