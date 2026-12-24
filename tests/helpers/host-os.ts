/** Makes this process report `osId` as its platform; the returned function restores the real one. */
export const pretendOs = (osId: NodeJS.Platform) => {
  const real = process.platform;
  Object.defineProperty(process, "platform", { value: osId });

  return () => {
    Object.defineProperty(process, "platform", { value: real });
  };
};
