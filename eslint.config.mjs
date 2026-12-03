import fioriTools from '@sap-ux/eslint-plugin-fiori-tools';

export default [
    { ignores: ['webapp/lib/**'] },
    ...fioriTools.configs.recommended
];
