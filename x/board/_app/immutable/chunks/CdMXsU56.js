
!function(){try{var e="undefined"!=typeof window?window:"undefined"!=typeof global?global:"undefined"!=typeof globalThis?globalThis:"undefined"!=typeof self?self:{},n=(new e.Error).stack;n&&(e._sentryDebugIds=e._sentryDebugIds||{},e._sentryDebugIds[n]="faaee902-6227-55c4-8c42-5aa00b82e1a5")}catch(e){}}();
import{a as r,b as a}from"./DojZ1WQL.js";const u="🎤",n="📳",i=["motion","sand","fluid","gforce"];function m(e){return!e||!Array.isArray(e.nodes)?!1:e.nodes.some(s=>(s==null?void 0:s.t)==="audio"||(s==null?void 0:s.m)!=null&&Object.values(s.m).some(o=>o&&a(Number(o.s))))}function f(e,s){return e.includes("audio")||s.some(o=>a(o))}function d(e){return!e||!Array.isArray(e.nodes)?!1:e.nodes.some(s=>i.includes(s==null?void 0:s.t)||(s==null?void 0:s.m)!=null&&Object.values(s.m).some(o=>o&&r(Number(o.s))))}function A(e,s){return e.some(o=>i.includes(o))||s.some(o=>r(o))}function l(e,s,o=!1){const t=(s?u:"")+(o?n:"");return t?`${t} ${e}`:e}function M(e,s="Unnamed"){var o;return l(((o=e==null?void 0:e.meta)==null?void 0:o.name)||s,m(e),d(e))}export{m as a,f as b,M as d,A as l,d as p,l as w};
//# sourceMappingURL=CdMXsU56.js.map

//# debugId=faaee902-6227-55c4-8c42-5aa00b82e1a5
