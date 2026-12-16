// The little of jStat (MIT) that stats.ts uses. jStat has no types of its own.
declare module "jstat" {
  interface Dist {
    cdf(x: number, ...params: number[]): number;
    pdf(x: number, ...params: number[]): number;
    inv(p: number, ...params: number[]): number;
  }
  const jstat: {
    jStat: {
      studentt: Dist; chisquare: Dist; centralF: Dist; beta: Dist; normal: Dist; lognormal: Dist; gamma: Dist; binomial: Dist;
      gammaln(x: number): number; gammafn(x: number): number; lowRegGamma(a: number, x: number): number;
    };
  };
  export default jstat;
}
