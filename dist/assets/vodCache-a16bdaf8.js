const c=new Map;function n(e,t){return`${e}::${t}`}function a(e){!e||!e.playUrl||!e.siteKey||!e.id||c.set(n(e.siteKey,e.id),e)}function i(e,t){return c.get(n(e,t))}export{a as c,i as g};
