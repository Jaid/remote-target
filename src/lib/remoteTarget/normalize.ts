import type {NormalizedRunInput, RunInput} from './types.ts'
import type {NodePath, PluginObject} from '@babel/core'

import {types as t, transformAsync} from '@babel/core'
import transformReactJsx from '@babel/plugin-transform-react-jsx'
import transformTypeScript from '@babel/plugin-transform-typescript'

const largeSourceCompactThreshold = 500_000
const getExportedName = (node: t.Identifier | t.StringLiteral) => (t.isIdentifier(node) ? node.name : node.value)
const globalProperty = (key: string) => t.memberExpression(t.identifier('globalThis'), t.stringLiteral(key), true)
const createExportBinding = (exportsKey: string, exportedName: string, expression: t.Expression) => {
  return t.expressionStatement(t.callExpression(t.memberExpression(t.identifier('Object'), t.identifier('defineProperty')), [
    globalProperty(exportsKey),
    t.stringLiteral(exportedName),
    t.objectExpression([
      t.objectProperty(t.identifier('enumerable'), t.booleanLiteral(true)),
      t.objectProperty(t.identifier('get'), t.arrowFunctionExpression([], expression)),
    ]),
  ]))
}
const collectStatements = (programPath: NodePath<t.Program>, exportsKey: string) => {
  const imports: Array<t.ImportDeclaration> = []
  const body: Array<t.Statement> = []
  for (const statement of programPath.node.body) {
    if (t.isImportDeclaration(statement)) {
      imports.push(statement)
      continue
    }
    if (t.isExportDefaultDeclaration(statement)) {
      const {declaration} = statement
      if ((t.isFunctionDeclaration(declaration) || t.isClassDeclaration(declaration)) && declaration.id) {
        body.push(declaration, createExportBinding(exportsKey, 'default', t.cloneNode(declaration.id)))
      } else if (t.isExpression(declaration) || t.isFunctionDeclaration(declaration) || t.isClassDeclaration(declaration)) {
        const target = t.memberExpression(globalProperty(exportsKey), t.identifier('default'))
        body.push(t.expressionStatement(t.assignmentExpression('=', target, t.toExpression(declaration))))
      }
      continue
    }
    if (t.isExportAllDeclaration(statement)) {
      const namespace = t.awaitExpression(t.importExpression(t.cloneNode(statement.source)))
      body.push(t.expressionStatement(t.callExpression(t.memberExpression(t.identifier('Object'), t.identifier('assign')), [globalProperty(exportsKey), namespace])))
      continue
    }
    if (!t.isExportNamedDeclaration(statement)) {
      body.push(statement)
      continue
    }
    if (statement.declaration) {
      body.push(statement.declaration)
      for (const [name, identifier] of Object.entries(t.getBindingIdentifiers(statement.declaration))) {
        body.push(createExportBinding(exportsKey, name, t.cloneNode(identifier)))
      }
      continue
    }
    const namespace = statement.source ? programPath.scope.generateUidIdentifier('remoteTargetModule') : undefined
    if (namespace && statement.source) {
      body.push(t.variableDeclaration('const', [t.variableDeclarator(namespace, t.awaitExpression(t.importExpression(t.cloneNode(statement.source))))]))
    }
    for (const specifier of statement.specifiers) {
      const name = getExportedName(specifier.exported)
      if (t.isExportNamespaceSpecifier(specifier) && namespace) {
        body.push(createExportBinding(exportsKey, name, t.cloneNode(namespace)))
      } else if (t.isExportSpecifier(specifier)) {
        const value = namespace ? t.memberExpression(t.cloneNode(namespace), t.stringLiteral(getExportedName(specifier.local)), true) : t.cloneNode(specifier.local)
        body.push(createExportBinding(exportsKey, name, value))
      }
    }
  }
  return {
    body,
    imports,
  }
}

type RewriteState = Pick<NormalizedRunInput, 'exportsKey' | 'hasReturnValue' | 'returnValueKey'>

const createNormalizationPlugin = (state: RewriteState) => (): PluginObject => {
  let canReturnExpression = false
  return {
    name: 'remote-target-normalization',
    visitor: {
      ReturnStatement(path) {
        if (!path.getFunctionParent()) {
          state.hasReturnValue = true
        }
      },
      Program: {
        enter({node}) {
          // Type erasure can expose an earlier expression that was not the final statement in the snippet.
          canReturnExpression = t.isExpressionStatement(node.body.at(-1)) && !node.body.some(statement => t.isImportOrExportDeclaration(statement))
        },
        exit(programPath) {
          // Capture exports after Babel has removed types and lowered runtime declarations such as enums.
          const {body, imports} = collectStatements(programPath, state.exportsKey)
          const last = body.at(-1)
          if (canReturnExpression && !state.hasReturnValue && t.isExpressionStatement(last)) {
            body[body.length - 1] = t.returnStatement(last.expression)
            state.hasReturnValue = true
          }
          const invocation = t.awaitExpression(t.callExpression(t.arrowFunctionExpression([], t.blockStatement(body), true), []))
          const result = globalProperty(state.returnValueKey)
          programPath.node.body = [
            ...imports,
            t.expressionStatement(t.assignmentExpression('=', globalProperty(state.exportsKey), t.objectExpression([]))),
            t.expressionStatement(state.hasReturnValue ? t.assignmentExpression('=', result, invocation) : invocation),
          ]
        },
      },
    },
  }
}

export const normalizeRunInput = async (input: RunInput): Promise<NormalizedRunInput> => {
  const inputCode = typeof input === 'function' ? input.toString() : input
  const uniqueId = crypto.randomUUID().replaceAll('-', '')
  const returnValueKey = `__remoteTargetReturnValue_${uniqueId}`
  const exportsKey = `__remoteTargetExports_${uniqueId}`
  const jsxFactoryName = `__remoteTargetJsx_${uniqueId}`
  const jsxFragmentName = `__remoteTargetFragment_${uniqueId}`
  const jsxPrelude = `const ${jsxFragmentName} = Symbol.for('remote-target.fragment')
const ${jsxFactoryName} = (type, props, ...children) => {
  const normalizedChildren = children.length === 0 ? undefined : children.length === 1 ? children[0] : children
  return {props: {...(props || {}), ...(normalizedChildren === undefined ? {} : {children: normalizedChildren})}, type}
}`
  const source = typeof input === 'function' ? `return await (${inputCode})()` : inputCode
  const rewrittenSource = `${jsxPrelude}\n${source}`
  const rewriteState = {
    exportsKey,
    hasReturnValue: false,
    returnValueKey,
  }
  const transformed = await transformAsync(rewrittenSource, {
    babelrc: false,
    compact: Buffer.byteLength(rewrittenSource, 'utf8') > largeSourceCompactThreshold ? true : undefined,
    configFile: false,
    filename: 'remote-target-input.tsx',
    parserOpts: {
      allowReturnOutsideFunction: true,
      plugins: ['decorators', 'jsx', 'typescript'],
    },
    plugins: [
      createNormalizationPlugin(rewriteState),
      [
        transformTypeScript,
        {
          jsxPragma: jsxFactoryName,
          jsxPragmaFrag: jsxFragmentName,
          optimizeConstEnums: true,
        },
      ],
      [
        transformReactJsx,
        {
          pragma: jsxFactoryName,
          pragmaFrag: jsxFragmentName,
          runtime: 'classic',
        },
      ],
    ],
    sourceMaps: false,
    sourceType: 'module',
  })
  if (!transformed?.code) {
    throw new Error('Babel did not return transformed code.')
  }
  return {
    ...rewriteState,
    inputCode,
    normalizedCode: transformed.code,
  }
}
