<script lang="ts">
  import { nodeDisplayLabel } from '$lib/script/nodeParams';
  import { Handle, Position, useUpdateNodeInternals, type NodeProps } from '@xyflow/svelte';
  import { onMount, onDestroy, getContext } from 'svelte';
  import { getNodeDefinition, disableIndividualAnimation, type RenderContext } from '$lib/flowStore';
  import { isDualInputType, nodeInputHandles, handleLeft } from '$lib/operatorArity';
  import { flowNodes as globalFlowNodes, flowEdges as globalFlowEdges, nodeOutputs as globalNodeOutputs, globalStartTime as globalGlobalStartTime, nodeParameters as globalNodeParameters } from '$lib/flowStore';
  import { renderConfig } from '$lib/renderConfig';
  import type { Writable } from 'svelte/store';

  let { data, id, type, ...nodeProps }: NodeProps & { type: string } = $props();

  // Get local stores from context (if available) or fall back to global
  const contextFlowNodes = getContext<Writable<any[]>>('flowNodes');
  const contextFlowEdges = getContext<Writable<any[]>>('flowEdges');
  const contextNodeOutputs = getContext<Writable<Map<string, ImageData>>>('nodeOutputs');
  const contextGlobalStartTime = getContext<Writable<number>>('globalStartTime');
  const contextNodeParameters = getContext<Writable<Map<string, Map<string, any>>>>('nodeParameters');

  // Use context stores if available, otherwise fall back to global
  const flowNodes = contextFlowNodes || globalFlowNodes;
  const flowEdges = contextFlowEdges || globalFlowEdges;
  const nodeOutputs = contextNodeOutputs || globalNodeOutputs;
  const globalStartTime = contextGlobalStartTime || globalGlobalStartTime;
  const nodeParameters = contextNodeParameters || globalNodeParameters;
  
  let canvasElement: HTMLCanvasElement;
  let ctx: CanvasRenderingContext2D | null = null;
  let animationFrame: number | null = null;
  let lastFrameTime: number;
  
  // Dynamic texture dimensions from renderConfig store
  let textureWidth = $state(100);
  let textureHeight = $state(50);
  
  // Subscribe to render config changes
  let configUnsubscribe: (() => void) | null = null;
  
  onMount(() => {
    configUnsubscribe = renderConfig.subscribe(config => {
      textureWidth = config.width;
      textureHeight = config.height;
      // Update canvas dimensions if it exists
      if (canvasElement) {
        canvasElement.width = textureWidth;
        canvasElement.height = textureHeight;
      }
    });
  });
  
  // Get the clean node type from data
  const nodeType = data.type as string;
  
  // Check if centralized rendering is active (only for global context, not preview)
  const useCentralizedRendering = !contextFlowNodes && disableIndividualAnimation();
  
  // Get connected input nodes
  function getInputNodes() {
    const edges = $flowEdges.filter(edge => edge.target === id);
    const nodes = $flowNodes;
    
    if (isDualInputType(nodeType)) {
      // For blend nodes, get both inputs
      const input1Edge = edges.find(e => e.targetHandle === 'input-1');
      const input2Edge = edges.find(e => e.targetHandle === 'input-2');
      
      const input1Node = input1Edge ? nodes.find(n => n.id === input1Edge.source) : null;
      const input2Node = input2Edge ? nodes.find(n => n.id === input2Edge.source) : null;
      
      return { input1: input1Node, input2: input2Node };
    } else {
      // For other nodes, get single input
      const inputEdge = edges[0];
      const inputNode = inputEdge ? nodes.find(n => n.id === inputEdge.source) : null;
      return { input: inputNode };
    }
  }
  
  // Get rendered output from a node
  function getNodeOutput(nodeId: string): ImageData | null {
    const outputs = $nodeOutputs;
    return outputs.get(nodeId) || null;
  }
  
  onMount(() => {
    ctx = canvasElement.getContext('2d', { willReadFrequently: true });
    lastFrameTime = performance.now();
    
    // Only start individual animation if centralized rendering is not active
    if (!useCentralizedRendering) {
      animate();
    }
  });

  function animate() {
    const currentTime = performance.now();
    render(currentTime);
    animationFrame = requestAnimationFrame(animate);
  }

  function render(currentTime: number) {
    if (!ctx) return;
    
    const totalTime = (Date.now() & 0xFFFFFFFF) / 1000; // Use synchronized global timestamp (truncated to 32-bit like ESP32)
    const deltaTime = (currentTime - lastFrameTime) / 1000; // Convert to seconds
    lastFrameTime = currentTime;
    
    // Start with black background
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, textureWidth, textureHeight);
    
    // Always handle single input first (no-op for blend nodes)
    const inputs = getInputNodes();
    if ('input' in inputs && inputs.input) {
      const inputData = getNodeOutput(inputs.input.id);
      if (inputData) {
        ctx.putImageData(inputData, 0, 0);
      }
    }
    
    // Get the node definition and call its render function
    const nodeDefinition = getNodeDefinition(nodeType);
    if (nodeDefinition) {
      const renderContext: RenderContext = {
        ctx,
        totalTime,
        deltaTime,
        width: textureWidth,
        height: textureHeight,
        getInputNodes,
        getNodeOutput,
        nodeId: id,
        // Pass the (context-local or global) stores so the WASM render path uses
        // THESE nodes/params for buffer assignment + parameters. In the editor
        // these are the global stores (unchanged behavior); in an isolated
        // preview they are the preview's local stores (fixes the black preview).
        nodes: $flowNodes,
        nodeParameters: $nodeParameters
      };
      
      nodeDefinition.render(renderContext);
    }
    
    // Store this node's output for other nodes to use
    const outputData = ctx.getImageData(0, 0, textureWidth, textureHeight);
    nodeOutputs.update(outputs => {
      outputs.set(id, outputData);
      return outputs;
    });
  }
  
  onDestroy(() => {
    if (animationFrame !== null) {
      cancelAnimationFrame(animationFrame);
    }
    // Clean up this node's output
    nodeOutputs.update(outputs => {
      outputs.delete(id);
      return outputs;
    });
    if (configUnsubscribe) {
      configUnsubscribe();
    }
  });
  
  const isBlendNode = isDualInputType(nodeType);
  const isOutputNode = nodeType === 'output';
  // Code nodes show only the inputs their program reads; xyflow must re-measure when that changes.
  const label = $derived(nodeDisplayLabel(nodeType, data.label as string | undefined, nodeType === 'script' ? $nodeParameters.get(id)?.get('src') : undefined));
  const inputHandles = $derived(nodeInputHandles(nodeType, nodeType === 'script' ? $nodeParameters.get(id)?.get('code') : undefined));
  const updateNodeInternals = useUpdateNodeInternals();
  $effect(() => { inputHandles.join(','); updateNodeInternals(id); });
</script>

<div 
  class="pattern-node" 
  class:blend-node={isBlendNode}
  role="button"
  tabindex="0"
  data-node-id={id}
>
  <canvas 
    bind:this={canvasElement}
    width={textureWidth}
    height={textureHeight}
    class="pattern-canvas"
  ></canvas>
  
  <div class="node-content">
    {label}
  </div>
  
  {#each inputHandles as handle, i (handle)}
    <Handle type="target" position={Position.Top} id={handle} style="left: {handleLeft(i, inputHandles.length)}" />
  {/each}
  
  {#if !isOutputNode}
    <Handle type="source" position={Position.Bottom} id="output" style="left: 50%" />
  {/if}
</div>

<style>
  .pattern-node {
    position: relative;
    background: transparent;
    color: white;
    border: 1px solid rgba(59, 130, 246, 0.3);
    font-weight: bold;
    width: 100px;
    height: 50px;
    border-radius: 4px;
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
  }
  
  .pattern-node:hover {
    border-color: rgba(59, 130, 246, 0.6);
    box-shadow: 0 0 8px rgba(59, 130, 246, 0.3);
  }
  
  .pattern-canvas {
    position: absolute;
    top: 0;
    left: 0;
    width: 100%;
    height: 100%;
    pointer-events: none;
    border-radius: 4px;
  }
  
  .node-content {
    position: relative;
    z-index: 1;
    text-align: center;
    font-size: 12px;
    color: white;
    text-shadow: 0 1px 2px rgba(0,0,0,0.8);
    pointer-events: none;
  }
  
  .blend-node {
    background: rgba(139, 92, 246, 0.1);
  }
</style> 