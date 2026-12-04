// Single entry point for the vendored view layer. Bare specifiers resolve through the
// import map in index.html, so every module shares one Preact instance.
import { h, render, Fragment, createContext } from 'preact'
import { useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback, useContext, useReducer } from 'preact/hooks'
import htm from 'htm'

export const html = htm.bind(h)
export { h, render, Fragment, createContext, useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback, useContext, useReducer }
