'use client';

import { useState } from 'react';

import { typedDir } from '@/lib/typed-dir';

import styles from './Products.module.css';

/**
 * The search box: a plain field in a GET form, its direction from what is
 * typed (never a fixed `auto`, which reads the empty value, not the placeholder).
 */
export function SearchField({
  q,
  max,
  placeholder,
}: {
  readonly q: string;
  readonly max: number;
  readonly placeholder: string;
}) {
  const [value, setValue] = useState(q);
  return (
    <input
      id="products-q"
      name="q"
      type="search"
      dir={typedDir(value)}
      value={value}
      onChange={(event) => setValue(event.target.value)}
      maxLength={max}
      placeholder={placeholder}
      className={styles.searchInput}
    />
  );
}
